import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logger } from "./logger.js";

const run = promisify(execFile);

/**
 * Finding and clearing stray CS+ processes.
 *
 * A CS+ instance holds an exclusive lock on the project and on the emulator, so a
 * process left behind by a timed-out script blocks every later build, flash and
 * debug call. The two executables are treated differently on purpose:
 *
 *   CubeSuite+.exe   console build -- only ever started by automation, safe to kill
 *   CubeSuiteW+.exe  GUI build     -- probably the user's own window, never killed
 *                                     unless they ask for it explicitly
 */

export const CONSOLE_IMAGE = "CubeSuite+.exe";
export const GUI_IMAGE = "CubeSuiteW+.exe";

export interface CsPlusProcess {
    image: string;
    pid: number;
    /** True for the GUI build, which is likely a person's session. */
    isGui: boolean;
}

/** Parse `tasklist /FO CSV /NH` output: "image","pid","session","#","mem" */
function parseTasklist(stdout: string): Array<{ image: string; pid: number }> {
    const out: Array<{ image: string; pid: number }> = [];
    for (const line of stdout.split(/\r?\n/)) {
        const fields = line.match(/"([^"]*)"/g);
        if (!fields || fields.length < 2) continue;
        const image = fields[0].slice(1, -1);
        const pid = Number.parseInt(fields[1].slice(1, -1), 10);
        if (Number.isFinite(pid)) out.push({ image, pid });
    }
    return out;
}

export async function listCsPlusProcesses(): Promise<CsPlusProcess[]> {
    const found: CsPlusProcess[] = [];

    for (const image of [CONSOLE_IMAGE, GUI_IMAGE]) {
        try {
            const { stdout } = await run("tasklist", [
                "/FI",
                `IMAGENAME eq ${image}`,
                "/FO",
                "CSV",
                "/NH",
            ]);
            for (const p of parseTasklist(stdout)) {
                // tasklist echoes the filter text when nothing matches.
                if (p.image.toLowerCase() !== image.toLowerCase()) continue;
                found.push({ image: p.image, pid: p.pid, isGui: image === GUI_IMAGE });
            }
        } catch (err) {
            logger.debug("tasklist failed", { image, err });
        }
    }

    return found;
}

export interface CleanupResult {
    killed: CsPlusProcess[];
    skipped: CsPlusProcess[];
    errors: Array<{ pid: number; message: string }>;
    /** Processes that exited by themselves once asked, before any kill. */
    exitedCleanly: CsPlusProcess[];
    /**
     * Left running because another process is holding the CS+ socket.
     *
     * These are healthy instances belonging to somebody else, and killing one is
     * the specific move that leaves an emulator claimed -- see the note on
     * `askToExit` failing for a reason other than absence.
     */
    heldByAnother: CsPlusProcess[];
    /**
     * Left running because they are debug daemons that could not be asked to exit
     * -- an orphan that did not answer its script channel, or one another live
     * session owns. Without the Integration Service there is no socket to report
     * "busy", so this is the only thing standing between them and taskkill.
     */
    unresponsive?: CsPlusProcess[];
}

/** How long to give CS+ to exit on its own after being asked. */
const GRACEFUL_EXIT_TIMEOUT_MS = 12_000;
const GRACEFUL_POLL_MS = 500;

/**
 * Terminate stray CS+ processes, asking politely first.
 *
 * `askToExit` is given the chance to shut CS+ down through its own socket. That
 * is not a nicety: a hard-killed CS+ never disconnects the debug tool, and an
 * E2 Lite left in that state needs its USB cable physically replugged -- there is
 * no software reset without elevation. This function used to go straight to
 * `taskkill /F`, which made the tool for clearing a stuck emulator a reliable way
 * to create one.
 *
 * Killing remains the fallback, because a CS+ that has stopped servicing its
 * socket cannot be reasoned with, and leaving it holding the project helps nobody.
 *
 * ⚠️ **But "would not shut down through the socket" has two causes, and only one
 * of them justifies a kill** (measured 2026-08-13). The CS+ Integration Service
 * serves a single client: a second connection is accepted and then never
 * answered, so `askToExit` times out and returns false while a perfectly healthy
 * CS+ is being used by another process. Killing it then is the exact move this
 * function exists to avoid -- it happened, to a live debug session, and cost a
 * check of whether the emulator had survived.
 *
 * So a probe distinguishes them: only a CS+ that nothing is holding gets killed.
 * One that is busy is reported instead, because the process holding the socket
 * is the only thing that can close it cleanly. `force` overrides that for the
 * case where the holder is gone but its connection is not.
 *
 * GUI instances are left alone unless `includeGui` is set.
 */
export interface KillOptions {
    includeGui?: boolean;
    /**
     * Chance to shut CS+ down through its own socket before anything is killed.
     * Returns whether something was listening and accepted the request.
     */
    askToExit?: () => Promise<boolean>;
    /**
     * Tells "nothing is there" apart from "something else is holding it". Only
     * consulted when the polite request did not do the job.
     */
    probeSocket?: () => Promise<"absent" | "busy" | "serving">;
    /** Kill even a CS+ another process is holding. */
    force?: boolean;
    /**
     * Pids that must not be force-killed unless `force` is set: debug daemons that
     * could not be asked to leave, found by quitOrphanDaemons. Killing one skips
     * disconnecting its debug tool, which on an E2 Lite costs a physical replug.
     */
    protectedPids?: number[];
    /** Overridable so the ordering can be tested without real processes. */
    listProcesses?: () => Promise<CsPlusProcess[]>;
    /** Overridable so tests do not have to invoke taskkill on a made-up pid. */
    kill?: (pid: number) => Promise<void>;
    /** How long to wait for a polite exit before killing. */
    gracefulTimeoutMs?: number;
}

export async function killCsPlusProcesses(options: KillOptions = {}): Promise<CleanupResult> {
    const includeGui = options.includeGui === true;
    const askToExit = options.askToExit;
    const list = options.listProcesses ?? listCsPlusProcesses;
    const kill =
        options.kill ??
        (async (pid: number) => {
            await run("taskkill", ["/F", "/T", "/PID", String(pid)]);
        });
    const gracefulTimeoutMs = options.gracefulTimeoutMs ?? GRACEFUL_EXIT_TIMEOUT_MS;
    const result: CleanupResult = {
        killed: [],
        skipped: [],
        errors: [],
        exitedCleanly: [],
        heldByAnother: [],
    };

    const initial = await list();
    const candidates = initial.filter((p) => !p.isGui || includeGui);
    result.skipped = initial.filter((p) => p.isGui && !includeGui);
    if (candidates.length === 0) return result;

    if (askToExit) {
        try {
            if (await askToExit()) {
                const deadline = Date.now() + gracefulTimeoutMs;
                while (Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, GRACEFUL_POLL_MS));
                    const alive = new Set((await list()).map((p) => p.pid));
                    if (!candidates.some((p) => alive.has(p.pid))) break;
                }
                const stillAlive = new Set((await list()).map((p) => p.pid));
                result.exitedCleanly = candidates.filter((p) => !stillAlive.has(p.pid));
            }
        } catch (err) {
            logger.debug("clean shutdown attempt failed; falling back to kill", { err });
        }
    }

    const cleanlyGone = new Set(result.exitedCleanly.map((p) => p.pid));
    const survivors = candidates.filter((p) => !cleanlyGone.has(p.pid));

    /* Before killing anything that ignored the request, find out why it did.
       A busy socket means the instance is alive and in use, not stuck. */
    if (survivors.length > 0 && options.probeSocket && options.force !== true) {
        try {
            if ((await options.probeSocket()) === "busy") {
                result.heldByAnother = survivors;
                logger.info("Left a CS+ alone: another process is holding its socket", {
                    pids: survivors.map((p) => p.pid),
                });
                return result;
            }
        } catch (err) {
            logger.debug("socket probe failed; treating it as not held", { err });
        }
    }

    const protectedPids = new Set(options.force === true ? [] : (options.protectedPids ?? []));
    for (const p of survivors) {
        if (cleanlyGone.has(p.pid)) continue;
        if (protectedPids.has(p.pid)) {
            result.unresponsive = [...(result.unresponsive ?? []), p];
            continue;
        }
        try {
            await kill(p.pid);
            result.killed.push(p);
            logger.info("Killed stray CS+ process", { image: p.image, pid: p.pid });
        } catch (err) {
            result.errors.push({
                pid: p.pid,
                message: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return result;
}
