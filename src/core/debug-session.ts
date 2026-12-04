import type { CsPlusConfig } from "../config/types.js";
import { throwIfCancelled } from "../server/request-context.js";
import { logger } from "../utils/logger.js";
import { type CsPlusDaemon, DaemonError, getDaemon } from "./daemon.js";
import {
    fromHex,
    type IsClient,
    parseListReply,
    parseMapReply,
    pyBool,
    toHex,
} from "./is-client.js";

/**
 * Debug-session state on top of the CS+ external-communications socket.
 *
 * The socket exposes 27 commands, all of which take the session id returned by
 * LaunchDebugSession. Only one session is tracked: CS+ debugs one project at a
 * time, and the emulator is a single physical resource.
 */

export class DebugSessionError extends Error {}

/**
 * resume(waitBreak) gave up waiting for a halt. Its own class because the caller
 * must be able to tell "waited and nothing stopped the target" apart from "the
 * run never started" -- csplus_debug_control used to catch everything here and
 * report a run from reset for a call that had failed before running anything.
 */
export class ResumeWaitTimeout extends DebugSessionError {}

/** Fallback deadline for resume(waitBreak) when the caller gives no timeoutMs. */
const RESUME_WAIT_DEFAULT_TIMEOUT_MS = 60_000;
/** How often resume(waitBreak) re-checks IsDebugSessionRunning once CS+ has acked. */
const RESUME_POLL_INTERVAL_MS = 100;
/**
 * Deadline for a step that blocks the script loop. Generous because stepping over
 * a slow function is legitimate; giving up here does not cancel the step, it only
 * stops waiting -- suspend over the socket is what ends it.
 */
const STEP_SCRIPT_TIMEOUT_MS = 60_000;
/**
 * Marks a session opened over the script channel, where there is no session id to
 * be had because there was no LaunchDebugSession to return one.
 *
 * Not id-shaped on purpose: a socket command built from this fails visibly rather
 * than quietly addressing some other session.
 */
const SCRIPT_CHANNEL_SESSION = "script-channel";

/** The one timer the script channel offers: debugger.XTime(), Go to Break. */
export const RUN_BREAK_TIMER = "Run-Break";
/** Connecting to a real emulator is slow; the Simulator is not. Budget for both. */
const CONNECT_SCRIPT_TIMEOUT_MS = 120_000;
/** Flash programming during a download is the slow part, not the file read. */
const DOWNLOAD_SCRIPT_TIMEOUT_MS = 180_000;
/** Disconnecting can take a while on real hardware; it must not be cut short. */
const DISCONNECT_SCRIPT_TIMEOUT_MS = 60_000;

export interface StopOutcome {
    /**
     * Null when the debug tool was disconnected properly. Anything else means the
     * emulator may still be claimed -- on an E2 Lite that needs a USB replug.
     */
    terminateError: string | null;
    csPlusStopped: boolean;
    /**
     * False when this process held no session, so nothing was terminated and no
     * debug tool was disconnected.
     *
     * Reporting this is not pedantry. `stop()` skipped its whole body in that
     * case and still returned a clean outcome, so the tool answered "Debug
     * session ended and CS+ shut down" while a session opened by another process
     * carried on running -- measured 2026-08-12, with the caller then believing
     * the emulator had been released.
     */
    hadSession: boolean;
}

/**
 * What a StopOutcome means for the emulator, worded once for every tool that
 * ends a session.
 *
 * csplus_debug_stop has always reported a failed disconnect, because that is the
 * case where the emulator is probably still claimed. csplus_cleanup ended the
 * same session and threw the outcome away -- so the tool people reach for when
 * something is stuck said nothing about the one thing that could still be stuck.
 */
export function describeDebugToolRelease(outcome: StopOutcome): {
    debugToolDisconnected: boolean;
    terminateError?: string;
    note?: string;
    warning?: string;
} {
    if (!outcome.terminateError) return { debugToolDisconnected: outcome.hadSession };
    /*
     * `C0602001 Already disconnected` says CS+ is not holding the debug tool --
     * the opposite of the situation the warning describes. Telling someone the
     * emulator is probably claimed and may need a physical replug, when nothing is
     * claiming it, gets a cable pulled for no reason.
     */
    if (/C0602001|already disconnected/i.test(outcome.terminateError)) {
        return {
            debugToolDisconnected: true,
            terminateError: outcome.terminateError,
            note:
                "Ending the session reported 'already disconnected', which means CS+ " +
                "was not holding the debug tool -- so nothing was left claimed and " +
                "there is nothing to clear. Usually the session had already ended, or " +
                "another process owned it. No replug is implied by this.",
        };
    }
    return {
        debugToolDisconnected: false,
        terminateError: outcome.terminateError,
        warning:
            "CS+ was shut down, but ending the debug session failed, so it never " +
            "disconnected the debug tool. The emulator is probably still claimed: " +
            "rfp-cli will return E3000204 and the next csplus_debug_start will " +
            "fail. On an E2 Lite only physically unplugging and reconnecting the " +
            "USB cable clears that -- csplus_detect_tools still reports the serial " +
            "number in this state, so it looks healthy and is not. Confirm with " +
            "csplus_flash_info, which actually connects.",
    };
}

export interface SessionInfo {
    sessionId: string | null;
    projectPath: string | null;
    daemonRunning: boolean;
    running: boolean | null;
    /** Debug tool CS+ is actually connected through, e.g. "E2Lite" or "Simulator". */
    debugTool: string | null;
}

export class DebugSessionManager {
    private daemon: CsPlusDaemon;
    private sessionId: string | null = null;

    constructor(config: CsPlusConfig) {
        this.daemon = getDaemon(config);
    }

    get client(): IsClient {
        return this.daemon.requireClient();
    }

    requireSession(): string {
        if (!this.sessionId) {
            throw new DebugSessionError("No debug session. Call csplus_debug_start first.");
        }
        return this.sessionId;
    }

    /**
     * Start CS+ (if needed) and open a debug session.
     *
     * `debugConfigName` is empty by default, which tells CS+ to use the debug tool
     * already configured on the project (Simulator, E1, E2 Lite, ...).
     */
    async start(options: {
        projectPath: string;
        debugConfigName?: string;
        blockDownload?: boolean;
        installationVersion?: string;
        debugTool?: string;
    }): Promise<SessionInfo> {
        await this.daemon.start({
            projectPath: options.projectPath,
            installationVersion: options.installationVersion,
            debugTool: options.debugTool,
        });

        // Only reuse a session the daemon can still reach. After a torn-down
        // connection the id is still held here while the session behind it is gone,
        // and returning it makes start() a no-op that reports success -- so every
        // later command fails against a session that was never launched.
        if (this.sessionId) {
            // Either channel can carry a session, so either one keeps the id
            // valid. Without the script channel here, a socket-less daemon would
            // throw its id away and relaunch on every call.
            if (this.daemon.status().connected || this.daemon.hasScriptChannel) {
                logger.info("Reusing existing debug session", { sessionId: this.sessionId });
                return this.info();
            }
            logger.warn("Discarding a debug session id whose connection is gone", {
                sessionId: this.sessionId,
            });
            this.sessionId = null;
        }

        if (!this.daemon.hasSocket) {
            // No Integration Service, so no LaunchDebugSession. The two steps it
            // performs are both reachable on the script channel, and doing them
            // by hand is what keeps a session possible at all on such an install.
            await this.daemon.runScriptCommand("connect", {}, CONNECT_SCRIPT_TIMEOUT_MS);
            try {
                if (!(options.blockDownload ?? false)) {
                    await this.daemon.runScriptCommand("download", {}, DOWNLOAD_SCRIPT_TIMEOUT_MS);
                    // LaunchDebugSession leaves the CPU at the reset vector; a bare
                    // Download does not. Measured on the Simulator 2026-09-22: without
                    // this, `go` ran from wherever the download left the PC, IsRunning
                    // went straight back to false and the backtrace was empty -- a
                    // session that looks open and executes nothing.
                    await this.daemon.runScriptCommand("reset");
                }
            } catch (err) {
                // Connected but not usable, and no session recorded -- so nothing
                // else would ever disconnect it, and the flash tools would find the
                // emulator claimed with no session to stop. Release it, then report.
                await this.daemon
                    .runScriptCommand("disconnect", {}, DISCONNECT_SCRIPT_TIMEOUT_MS)
                    .catch(() => undefined);
                throw err;
            }
            // There is no id to be had -- ids come from LaunchDebugSession. This
            // sentinel is deliberately not id-shaped: anything that sends it to
            // the socket should fail loudly rather than address session "1".
            this.sessionId = SCRIPT_CHANNEL_SESSION;
            logger.info("Debug session started over the script channel", {
                integrationService: this.daemon.status().integrationService,
            });
            return this.info();
        }

        const reply = await this.client.sendCommand(
            "LaunchDebugSession",
            options.debugConfigName ?? "",
            pyBool(options.blockDownload ?? false),
        );
        this.sessionId = reply.trim();
        logger.info("Debug session started", { sessionId: this.sessionId });
        return this.info();
    }

    /**
     * End the session and, unless asked otherwise, shut CS+ down.
     *
     * `TerminateDebugSession` is the step that disconnects the debug tool, and
     * losing it is not cosmetic: CS+ then exits with the emulator still claimed,
     * and an E2 Lite stays wedged (rfp-cli `E3000204`) until it is physically
     * replugged. This used to swallow the failure into a log line and shut CS+
     * down anyway, so the caller was told the session "ended and CS+ shut down"
     * while the emulator was being left unusable. Measured 2026-08-10, ending a
     * session with the target still running.
     *
     * So: halt the target first, retry once, and report what happened rather
     * than deciding on the caller's behalf that it did not matter.
     */
    async stop(options: { keepCsPlusRunning?: boolean } = {}): Promise<StopOutcome> {
        let terminateError: string | null = null;
        const hadSession = this.sessionId !== null;

        if (this.sessionId) {
            // A running target is the case that was seen to fail. Suspending is
            // best-effort: if it does not work, terminating is still worth trying.
            try {
                if (await this.isRunning()) await this.suspend();
            } catch (err) {
                logger.warn("Could not halt the target before ending the session", {
                    error: err instanceof Error ? err.message : String(err),
                });
            }

            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    if (this.daemon.hasSocket) {
                        await this.client.sendCommand("TerminateDebugSession", this.sessionId);
                    } else {
                        // debugger.Disconnect() is the step that releases the
                        // emulator, and it reports failure by returning False
                        // rather than raising -- so check the reply. Letting a
                        // False through here is exactly how an E2 Lite ends up
                        // claimed until someone replugs it.
                        const reply = await this.daemon.runScriptCommand(
                            "disconnect",
                            {},
                            DISCONNECT_SCRIPT_TIMEOUT_MS,
                        );
                        const outcome = reply.data as {
                            disconnected: boolean;
                            error?: string;
                        };
                        if (!outcome.disconnected) {
                            throw new DebugSessionError(
                                `debugger.Disconnect() did not disconnect the debug tool${
                                    outcome.error ? `: ${outcome.error}` : ""
                                }`,
                            );
                        }
                    }
                    terminateError = null;
                    break;
                } catch (err) {
                    // Log the message, not the Error object -- it serialises to {}
                    // and the one time this mattered the reason was lost with it.
                    terminateError = err instanceof Error ? err.message : String(err);
                    logger.warn("Could not terminate debug session cleanly", {
                        attempt,
                        error: terminateError,
                    });
                    if (attempt < 2) await new Promise((r) => setTimeout(r, 500));
                }
            }
            this.sessionId = null;
        }

        if (!options.keepCsPlusRunning) {
            await this.daemon.stop();
        }

        return { terminateError, csPlusStopped: options.keepCsPlusRunning !== true, hadSession };
    }

    async info(): Promise<SessionInfo> {
        const daemonStatus = this.daemon.status();
        let running: boolean | null = null;
        if (this.sessionId && (daemonStatus.connected || this.daemon.hasScriptChannel)) {
            try {
                running = await this.isRunning();
            } catch {
                running = null;
            }
        }
        return {
            sessionId: this.sessionId,
            projectPath: daemonStatus.projectPath,
            daemonRunning: daemonStatus.running,
            running,
            debugTool: this.daemon.debugToolStatus?.toolAfter ?? null,
        };
    }

    async isRunning(): Promise<boolean> {
        this.requireSession();
        if (!this.daemon.hasSocket) {
            const reply = await this.daemon.runScriptCommand("isRunning");
            return (reply.data as { running: boolean }).running;
        }
        const reply = await this.client.sendCommand("IsDebugSessionRunning", this.requireSession());
        return reply.trim() === "running";
    }

    /** Download the project's load module, or a specific file. */
    async download(file?: string, offset = 0): Promise<void> {
        const sid = this.requireSession();
        if (!this.daemon.hasSocket) {
            // Offset has no equivalent here: Download.LoadModule places the module
            // where its own records say, and silently ignoring a requested offset
            // would put code at an address the caller did not ask for.
            if (offset !== 0) {
                throw new DebugSessionError(
                    "Downloading at an offset needs the Integration Service socket, which " +
                        "is not available. Download without an offset, or install the " +
                        "component -- see README.md.",
                );
            }
            await this.daemon.runScriptCommand(
                "download",
                { file: file ?? "" },
                DOWNLOAD_SCRIPT_TIMEOUT_MS,
            );
            // Same reason as in start(): Download.LoadModule writes the image but
            // leaves the PC where it was, so without this a continue afterwards
            // runs from the old position, IsRunning drops back to false and the
            // backtrace is empty -- a download that reports success and executes
            // nothing. Measured on the Simulator 2026-09-22.
            await this.daemon.runScriptCommand("reset");
            return;
        }
        if (!file) {
            await this.client.sendCommand("DownloadLoadmodule", sid);
            return;
        }
        await this.client.sendCommand(
            "DownloadLoadmodule",
            sid,
            file,
            toHex(offset),
            pyBool(true),
            pyBool(true),
            pyBool(false),
            "",
        );
    }

    /**
     * Run the target. **This restarts the program; it does not continue it.**
     *
     * The 27-command socket has no "continue": `ResumeDebugSession` runs from
     * reset every time. Measured on the Simulator with a 4 Hz timer ISR
     * incrementing a counter, breakpoints cleared, and two seconds between
     * resume and suspend:
     *
     *     run 1: g_it_count = 8      run 3: g_it_count = 8
     *     run 2: g_it_count = 8      run 4: g_it_count = 8
     *
     * Continuing would have given 8, 16, 24, 32. A value written into RAM before
     * a resume (30000) reads back as 0 afterwards, which is the startup code
     * reinitialising `.data` -- a reset, not a continue.
     *
     * This makes the usual debugger idiom a lie: "run, hit the breakpoint, run
     * again, hit it again" produces two halts at the same PC with the same
     * variable values, and looks exactly like code that does not work. To watch
     * something progress, either step (which does continue), or clear the
     * breakpoints and let it free-run for a measured interval.
     *
     * With `waitBreak` CS+ is *supposed* to withhold its reply until the target
     * halts, so a program that never reaches a breakpoint would block forever;
     * `timeoutMs` bounds that wait, and on expiry the caller should suspend the
     * target to get back to a known state.
     *
     * That contract does not hold when there is nothing for CS+ to wait on: with
     * every breakpoint skipped (csplus_breakpoint skip) or none set at all, CS+
     * acks `ResumeDebugSession(...,True)` in a handful of milliseconds while the
     * target keeps running (observed empirically).
     * A caller that took the resolved promise at face value would treat that as
     * "halted" and read a PC from a running target, or simply believe the run
     * command "succeeded" without ever getting the timeout warning it needs to
     * know the wait didn't do anything.
     *
     * So after CS+'s reply, if `waitBreak` was requested this polls
     * `IsDebugSessionRunning` until the target is actually halted, still bounded
     * by `timeoutMs`. When CS+ genuinely blocked until a break, the target is
     * already halted and this adds only the one confirming poll.
     */
    async resume(waitBreak = false, timeoutMs?: number): Promise<void> {
        const sid = this.requireSession();
        if (!this.daemon.hasSocket) {
            // ResumeDebugSession is a reset followed by a run, and both exist on
            // this channel. It was never ported, so on a socket-less install "run"
            // failed outright -- and with waitForBreak the tool caught that failure
            // and reported a run from reset that had not happened.
            //
            // Waiting is safer here than on the socket: `go` returns at once and
            // the wait below is our own polling, so a wait that expires tears
            // nothing down. On the socket the wait is CS+ blocking a command, and
            // expiring is what wedges an E2 Lite (CLAUDE.md 0).
            await this.daemon.runScriptCommand("reset");
            await this.daemon.runScriptCommand("go");
        } else {
            await this.client.send(
                ["ResumeDebugSession", sid, pyBool(waitBreak)].join(","),
                timeoutMs,
            );
        }

        if (!waitBreak) return;

        const deadline = Date.now() + (timeoutMs ?? RESUME_WAIT_DEFAULT_TIMEOUT_MS);
        for (;;) {
            if (!(await this.isRunning())) return;
            // A safe point: the resume was already acted on, so stopping the wait
            // leaves the target running, exactly as a waitForBreak:false run would.
            throwIfCancelled("while waiting for a break (the target is still running)");
            if (Date.now() >= deadline) {
                throw new ResumeWaitTimeout(
                    `resume(waitBreak) did not halt within ${timeoutMs ?? RESUME_WAIT_DEFAULT_TIMEOUT_MS}ms ` +
                        "(CS+ acked the resume but the target is still running -- likely no enabled " +
                        "breakpoint for it to stop at).",
                );
            }
            await new Promise((r) => setTimeout(r, RESUME_POLL_INTERVAL_MS));
        }
    }

    /**
     * Continue from where the target is halted -- the debugger idiom `resume()`
     * cannot provide.
     *
     * This is the one execution command that does not go over the socket, because
     * the socket has no continue at all: its only run is `ResumeDebugSession`,
     * measured to restart from reset. `debugger.Go` is documented as "this function
     * continues program execution", and it reaches the same session because the
     * daemon script lives in the CS+ process that holds it.
     *
     * `GoOption.Normal` keeps breakpoints enabled and returns without waiting, so
     * the caller polls `isRunning()` the same way it does after a resume. There is
     * deliberately no wait-for-break variant: blocking inside the script would stop
     * it servicing further commands, and a wait that cannot be cancelled is what
     * wedges an E2 Lite (see `csplus_debug_control`).
     *
     * What survives that a resume destroys: RAM written from the debugger, the
     * current PC, and everything the program has computed so far. That makes
     * "halt, change a variable, carry on" work -- the thing the GUI's Go button
     * does and this interface could not.
     */
    async continueRun(): Promise<void> {
        this.requireSession();
        if (await this.isRunning()) {
            throw new DebugSessionError(
                "The target is already running; there is nothing to continue. " +
                    "Pause it first if you meant to change something and carry on.",
            );
        }
        await this.daemon.runScriptCommand("go");
    }

    /**
     * Halt the target, and treat "it had already stopped" as the no-op it is.
     *
     * CS+ answers a suspend on a halted target with `E1710024 Failed to stop the
     * debugging tool / [direct cause] User program has been stopped (E1200769)`,
     * which reads exactly like the debug tool refusing to work. Two calls hit it
     * during one end-to-end run, both simply by racing their own status check --
     * the target stopped in the moment between asking and telling.
     *
     * The check and the error test are both needed: the first avoids the round
     * trip in the common case, the second covers the race the check cannot.
     *
     * `wasRunning` false means nothing needed stopping.
     */
    async suspend(): Promise<{ wasRunning: boolean }> {
        const sid = this.requireSession();
        if (!(await this.isRunning())) return { wasRunning: false };

        try {
            if (!this.daemon.hasSocket) {
                await this.daemon.runScriptCommand("stop");
            } else {
                await this.client.sendCommand("SuspendDebugSession", sid);
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (/E1200769|program has been stopped/i.test(message)) return { wasRunning: false };
            // The target stopping between the check above and the halt is a real
            // race, seen twice. On the socket that arrives as E1200769; on the
            // script channel the message is wrapped by the daemon and what
            // debugger.Stop() does to an already-halted target is NOT measured.
            // So ask the target what state it is in rather than pattern-matching a
            // message whose shape is a guess -- and if even that cannot be
            // answered, treat the original failure as real.
            if (!this.daemon.hasSocket) {
                const stillRunning = await this.isRunning().catch(() => true);
                if (!stillRunning) return { wasRunning: false };
            }
            throw err;
        }
        return { wasRunning: true };
    }

    async reset(): Promise<void> {
        this.requireSession();
        if (!this.daemon.hasSocket) {
            await this.daemon.runScriptCommand("reset");
            return;
        }
        await this.client.sendCommand("ResetDebugSession", this.requireSession());
    }

    /** `instruction` steps one machine instruction; otherwise one source line. */
    async stepIn(instruction = false): Promise<void> {
        if (!this.daemon.hasSocket) {
            this.requireSession();
            await this.daemon.runScriptCommand("step", { instruction }, STEP_SCRIPT_TIMEOUT_MS);
            return;
        }
        await this.client.sendCommand("StepIn", this.requireSession(), instruction ? "0" : "1");
    }

    /**
     * Step over the call on the current line, or run until the current function
     * returns. Both go through the script channel: the socket has `StepIn` only.
     *
     * Unlike `continueRun` these block inside the script until the step finishes,
     * which stops the command loop servicing anything else for the duration. That
     * is survivable, and measured: with the loop deliberately blocked for six
     * seconds, `IsDebugSessionRunning`, `GetRegister` and `SuspendDebugSession`
     * all still answered in 0-10ms. So a step that runs long does not strand the
     * session -- the socket is still there to suspend the target with.
     *
     * Typically: step over 121-374ms, step out 1054ms out of
     * a function the source-line stepper could not escape at all.
     */
    async stepOver(timeoutMs = STEP_SCRIPT_TIMEOUT_MS): Promise<void> {
        this.requireSession();
        await this.daemon.runScriptCommand("stepOver", {}, timeoutMs);
    }

    async stepOut(timeoutMs = STEP_SCRIPT_TIMEOUT_MS): Promise<void> {
        this.requireSession();
        await this.daemon.runScriptCommand("stepOut", {}, timeoutMs);
    }

    /** The raw ReadMemory reply. See readMemoryBytes for why it needs care. */
    async readMemory(address: number, length: number): Promise<string> {
        if (!this.daemon.hasSocket) {
            // Rendered into the socket's own format so callers that parse it keep
            // working. Zero-padded, which the socket's %x is not -- see
            // readMemoryBytes; padding here can only make that parsing safer.
            const bytes = await this.readMemoryBytes(address, length);
            return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
        }
        return (
            await this.client.sendCommand(
                "ReadMemory",
                this.requireSession(),
                toHex(address),
                toHex(length),
            )
        ).trim();
    }

    /**
     * Read memory as byte values.
     *
     * ReadMemory formats each byte with %x and does NOT zero-pad, so 0x0A comes
     * back as "a" and the reply cannot be split reliably: 16 zero bytes arrive as
     * "0000000000000000", the same 16 characters as 8 ordinary bytes would produce.
     *
     * When the reply is exactly 2 characters per byte, every byte was >= 0x10 and
     * pairing is provably correct. Otherwise at least one byte was short, so the
     * range is re-read one byte at a time, where no ambiguity is possible.
     */
    async readMemoryBytes(address: number, length: number): Promise<number[]> {
        if (!this.daemon.hasSocket) {
            // debugger.Memory.Read answers with numbers, so none of the %x
            // ambiguity below applies -- there is nothing to disambiguate.
            const reply = await this.daemon.runScriptCommand("readMemory", { address, length });
            const bytes = (reply.data as { bytes: Array<number | null> }).bytes;
            // The script already refuses a byte it could not convert, so this is the
            // belt to that braces: a null here would be reported as data by the
            // "bytes" format and would throw on .toString() in a hex dump.
            const missing = bytes.findIndex((b) => typeof b !== "number");
            if (missing !== -1) {
                throw new DebugSessionError(
                    `CS+ gave no value for the byte at 0x${toHex(address + missing)} ` +
                        `(byte ${missing} of ${length}).`,
                );
            }
            return bytes as number[];
        }
        const reply = (await this.readMemory(address, length)).replace(/[^0-9a-f]/gi, "");

        if (reply.length === length * 2) {
            const bytes: number[] = [];
            for (let i = 0; i < reply.length; i += 2) {
                bytes.push(Number.parseInt(reply.slice(i, i + 2), 16));
            }
            return bytes;
        }

        logger.debug("Ambiguous ReadMemory reply, falling back to per-byte reads", {
            length,
            replyLength: reply.length,
        });

        const bytes: number[] = [];
        for (let i = 0; i < length; i++) {
            const one = (await this.readMemory(address + i, 1)).replace(/[^0-9a-f]/gi, "");
            const value = Number.parseInt(one, 16);
            // An empty or malformed reply must not become 0x00. This is the one
            // place where a silent wrong answer is indistinguishable from a real
            // zero byte, and zero is exactly what unwritten memory looks like.
            if (one.length === 0 || Number.isNaN(value)) {
                throw new DebugSessionError(
                    `ReadMemory returned no usable value for ${toHex(address + i)} while ` +
                        `reading ${length} bytes from ${toHex(address)}. ` +
                        "Refusing to report it as 0x00.",
                );
            }
            bytes.push(value);
        }
        return bytes;
    }

    async writeMemory(address: number, length: number, data: string): Promise<void> {
        if (!this.daemon.hasSocket) {
            const hex = data.replace(/[^0-9a-f]/gi, "");
            if (hex.length !== length * 2) {
                throw new DebugSessionError(
                    `Expected ${length * 2} hex characters for ${length} byte(s), got ` +
                        `${hex.length}. Without the Integration Service the bytes are written ` +
                        "one at a time, so the payload has to be unambiguous.",
                );
            }
            const bytes: number[] = [];
            for (let i = 0; i < hex.length; i += 2) {
                bytes.push(Number.parseInt(hex.slice(i, i + 2), 16));
            }
            await this.daemon.runScriptCommand("writeMemory", { address, bytes });
            return;
        }
        await this.client.sendCommand(
            "WriteMemory",
            this.requireSession(),
            toHex(address),
            toHex(length),
            data,
        );
    }

    async getRegister(name: string): Promise<number> {
        if (!this.daemon.hasSocket) {
            const reply = await this.daemon.runScriptCommand("getRegister", { name });
            const value = (reply.data as { value: number | null }).value;
            if (value === null) {
                throw new DebugSessionError(
                    `CS+ gave no numeric value for register "${name}". The name may not be a ` +
                        "register on this device.",
                );
            }
            return value;
        }
        return fromHex(await this.client.sendCommand("GetRegister", this.requireSession(), name));
    }

    /**
     * Write a CPU register. The socket can only read them (`GetRegister`), so this
     * goes through the script channel to `debugger.Register.SetValue`.
     *
     * That API reports refusal by returning False rather than raising, which the
     * script turns into an error -- otherwise an unknown register name would read
     * back as a successful write of nothing.
     *
     * The write is verified here as well, because "CS+ accepted it" and "the
     * register now holds that value" are not the same claim: a register the device
     * masks bits in would accept the write and hold something else.
     */
    async setRegister(name: string, value: number): Promise<{ readBack: number }> {
        this.requireSession();
        if (await this.isRunning()) {
            throw new DebugSessionError(
                `The target is running, so "${name}" cannot be written. Pause it first.`,
            );
        }
        await this.daemon.runScriptCommand("setRegister", { name, value });
        return { readBack: await this.getRegister(name) };
    }

    /**
     * The call stack, from `debugger.Where` -- another thing the socket has no
     * command for, and the direct answer to "how did execution get here".
     *
     * Frames come back as `file#function#line` strings. One entry is not a frame
     * at all: on RL78 and 78K0R, CS+ inserts "--- Information below might be
     * inaccurate." into the list with `Number` unset, and everything after it is
     * a guess. That entry is preserved rather than filtered, because dropping it
     * would leave unreliable frames looking exactly like reliable ones.
     */
    async backtrace(): Promise<{
        frames: Array<{ number: number | null; text: string }>;
        execMs: number;
    }> {
        this.requireSession();
        if (await this.isRunning()) {
            throw new DebugSessionError(
                "The target is running, so there is no stack to walk. Pause it first.",
            );
        }
        const reply = await this.daemon.runScriptCommand("where");
        return {
            frames: (reply.data ?? []) as Array<{ number: number | null; text: string }>,
            execMs: reply.execMs,
        };
    }

    /**
     * Disassemble `count` instructions from `address`, which may be a symbol name
     * or a hex string -- CS+ resolves both.
     */
    async disassemble(
        address: string,
        count: number,
    ): Promise<Array<{ address: number; code: string | null; mnemonic: string }>> {
        this.requireSession();
        if (await this.isRunning()) {
            throw new DebugSessionError(
                "The target is running, so its code memory cannot be read. Pause it first.",
            );
        }
        const reply = await this.daemon.runScriptCommand("disassemble", { address, count });
        return (reply.data ?? []) as Array<{
            address: number;
            code: string | null;
            mnemonic: string;
        }>;
    }

    /**
     * Arm a Printf action event: every time the target reaches `address`, CS+
     * records the value of `expression` and execution carries straight on.
     *
     * This is the only way to watch a variable on an E1/E2 Lite without stopping
     * the target, which otherwise refuses reads during execution entirely. It is
     * not a hidden halt-read-resume either -- it delivers a steady
     * 1.7 results/s across 3s, 6s and 12s windows, where a break and resume cycle
     * alone costs ~0.7s and could not have kept up.
     *
     * `Set` returns None rather than raising, and None means nothing definite.
     * While the target runs it declines and no results ever appear. But measured
     * 2026-08-11 with the target halted, it returned None and armed the event
     * anyway: the list showed `Python ActionEvent0001` at that address, and the
     * next drain carried its results. Treating None as failure was therefore
     * wrong in exactly the direction the check existed to prevent -- a working
     * event reported as broken.
     *
     * So the return value is a hint and the list is the answer, the same way
     * setRegister reads its register back. Only when neither produces an event is
     * this a failure.
     */
    async setActionEvent(options: {
        address: string;
        expression: string;
        output?: string;
    }): Promise<{ number: number; confirmedByList: boolean }> {
        this.requireSession();
        if (await this.isRunning()) {
            throw new DebugSessionError(
                "The target must be halted to arm an action event. CS+ silently declines to " +
                    "set one while the program runs -- it returns no event number and no error, " +
                    "and nothing is ever recorded. Pause, arm it, then continue.",
            );
        }
        const reply = await this.daemon.runScriptCommand("setActionEvent", {
            address: options.address,
            expression: options.expression,
            output: options.output ?? "",
        });
        const data = reply.data as { number: number | null; raw: string } | null;
        if (data && data.number !== null) {
            return { number: data.number, confirmedByList: false };
        }

        // No number came back. Ask what is actually armed before calling it a
        // failure -- CS+ has been seen to return nothing for an event it created.
        const armed = (await this.listActionEvents()).find(
            (event) => event.address === options.address && event.expression === options.expression,
        );
        if (armed) return { number: armed.number ?? 0, confirmedByList: true };

        throw new DebugSessionError(
            `CS+ would not set an action event at "${options.address}" ` +
                `(it returned ${data?.raw ?? "nothing"}), and none is listed there afterwards. ` +
                "Check that the address or symbol exists and that the expression can be " +
                "evaluated at that point.",
        );
    }

    /**
     * Take everything recorded so far. **This empties the buffer** -- CS+ clears
     * results as it hands them over, so a value read once cannot be read again.
     */
    async drainActionEvents(): Promise<Array<{ address: string; expression: string }>> {
        this.requireSession();
        const reply = await this.daemon.runScriptCommand("getActionEvents", {}, 60_000);
        return (reply.data ?? []) as Array<{ address: string; expression: string }>;
    }

    async listActionEvents(): Promise<
        Array<{
            number: number | null;
            name: string;
            enabled: boolean;
            address: string;
            output: string;
            expression: string;
        }>
    > {
        this.requireSession();
        const reply = await this.daemon.runScriptCommand("listActionEvents");
        return (reply.data ?? []) as Array<{
            number: number | null;
            name: string;
            enabled: boolean;
            address: string;
            output: string;
            expression: string;
        }>;
    }

    async clearActionEvents(): Promise<number> {
        this.requireSession();
        const reply = await this.daemon.runScriptCommand("clearActionEvents");
        return ((reply.data as { removed?: number } | null)?.removed ?? 0) as number;
    }

    async symbolToAddress(symbol: string): Promise<number> {
        if (!this.daemon.hasSocket) return this.addressOfExpression(symbol);
        return fromHex(
            await this.client.sendCommand("SymbolToAddress", this.requireSession(), symbol),
        );
    }

    async sourceLineAddress(file: string, line: number): Promise<number | null> {
        if (!this.daemon.hasSocket) {
            // "file.c#123" is an address expression, so the same call covers both.
            try {
                return await this.addressOfExpression(`${file}#${line}`);
            } catch (err) {
                // The socket answers an unknown line with an empty reply, and
                // callers read null as "no code there" -- so only the resolution
                // failure may become null. Swallowing everything would report a
                // dead daemon or a timed-out command as a line without code, and
                // send the caller looking in the wrong place entirely.
                if (err instanceof DebugSessionError) return null;
                throw err;
            }
        }
        const reply = (
            await this.client.sendCommand(
                "GetSourceLineAddress",
                this.requireSession(),
                file,
                String(line),
            )
        ).trim();
        return reply === "" ? null : fromHex(reply);
    }

    /**
     * `debugger.Address`, which evaluates an address EXPRESSION -- so it covers a
     * plain symbol and a `file#line` alike. Only usable once connected.
     */
    private async addressOfExpression(expression: string): Promise<number> {
        const reply = await this.daemon.runScriptCommand("address", { expression });
        const address = (reply.data as { address: number | null }).address;
        if (address === null) {
            throw new DebugSessionError(`CS+ could not resolve "${expression}" to an address.`);
        }
        return address;
    }

    /** Breakpoints are global to CS+, so these take no session id. */
    async listBreakpoints(): Promise<string[]> {
        if (!this.daemon.hasSocket) {
            // Rendered to match GetAllBreakpoints' "number:address" entries, which
            // is what the tool formats. Address1 is the only one an execution
            // breakpoint uses; 2..4 exist for combined breaks.
            const rows = await this.breakpointInformation();
            return rows.map((r) => `${r.number ?? "?"}:${r.addresses[0] ?? ""}`);
        }
        const reply = (await this.client.send("GetAllBreakpoints")).trim();
        return reply === "" ? [] : reply.split("|");
    }

    async addAddressBreakpoint(
        address: number,
        breakpointType = "",
        temporary = false,
    ): Promise<number> {
        if (!this.daemon.hasSocket) {
            if (breakpointType) {
                // Refused rather than ignored. This part has one hardware break
                // resource and execution breakpoints and data watches compete for
                // it, so silently substituting CS+'s default for a requested type
                // is what makes a later csplus_breakpoint watch fail for reasons
                // the caller cannot see.
                throw new DebugSessionError(
                    `Choosing a breakpoint type ("${breakpointType}") needs the Integration ` +
                        "Service socket; debugger.Breakpoint.Set takes a BreakCondition with " +
                        "no type field. Omit it to let CS+ choose.",
                );
            }
            if (temporary) {
                // BreakCondition has no "delete on hit". Silently setting a
                // permanent one would leave a breakpoint behind that the caller
                // believes is gone -- and a stray breakpoint is exactly what makes
                // a target halt "on its own" in a later session (CLAUDE.md 5).
                throw new DebugSessionError(
                    "A temporary breakpoint needs the Integration Service socket; " +
                        "debugger.Breakpoint.Set has no delete-on-hit. Set a normal one and " +
                        "remove it yourself.",
                );
            }
            const reply = await this.daemon.runScriptCommand("setAddressBreak", {
                address: `0x${toHex(address)}`,
            });
            const number = (reply.data as { number: number | null }).number;
            if (number === null) {
                throw new DebugSessionError(
                    `CS+ gave no breakpoint number for 0x${toHex(address)}.`,
                );
            }
            return number;
        }
        const reply = await this.client.sendCommand(
            "AddAddressBreakpoint",
            toHex(address),
            breakpointType,
            pyBool(temporary),
        );
        const id = Number.parseInt(reply.trim(), 10);
        if (Number.isNaN(id)) {
            throw new DebugSessionError(`Unexpected breakpoint id: "${reply}"`);
        }
        return id;
    }

    /**
     * Set a data breakpoint: stop when a variable is read, written or either.
     *
     * The socket only knows execution breakpoints at an address
     * (`AddAddressBreakpoint`), so "who writes this variable?" had no answer at
     * all. `debugger.Breakpoint.Set` takes a BreakCondition and does know, which
     * is also why it cannot be reached over the socket -- it wants an object.
     *
     * Combine with backtrace(): halt on the write, then read the call stack to
     * see which function did it.
     *
     * These are hardware breakpoints and RL78 has very few of them, so failure
     * here is ordinary rather than exceptional -- CS+ refusing one usually means
     * they are all in use.
     */
    async setDataBreakpoint(options: {
        address: string;
        breakType: "Read" | "Write" | "Access";
        data?: number;
        accessSize?: number;
    }): Promise<number> {
        this.requireSession();
        const reply = await this.daemon.runScriptCommand("setDataBreak", {
            address: options.address,
            breakType: options.breakType,
            data: options.data ?? null,
            accessSize: options.accessSize ?? null,
        });
        const info = reply.data as { number: number | null; raw: string } | null;
        if (!info || info.number === null) {
            throw new DebugSessionError(
                `CS+ would not set a ${options.breakType} breakpoint on "${options.address}" ` +
                    `(it returned ${info?.raw ?? "nothing"}). Data breakpoints use hardware ` +
                    "break resources, of which RL78 devices have very few -- clear the existing " +
                    "breakpoints and try again, or check the symbol exists.",
            );
        }
        return info.number;
    }

    /** Breakpoints with their type and enabled state, which the socket's list omits. */
    async breakpointInformation(): Promise<
        Array<{
            number: number | null;
            name: string;
            enabled: boolean;
            breakType: string;
            addresses: string[];
        }>
    > {
        this.requireSession();
        const reply = await this.daemon.runScriptCommand("breakpointInformation");
        return (reply.data ?? []) as Array<{
            number: number | null;
            name: string;
            enabled: boolean;
            breakType: string;
            addresses: string[];
        }>;
    }

    /**
     * Delete, enable or disable one breakpoint.
     *
     * The socket can only remove all of them, which is a poor trade when the
     * breakpoint being kept is a data watch: those use hardware break resources
     * that RL78 devices have very few of, so re-arming one is not free.
     *
     * Two things make the underlying API easy to misuse, and both are handled in
     * the script: it answers True/False rather than raising, and calling it with
     * no number applies to *every* breakpoint -- so a number that went missing on
     * the way through would silently turn "disable this one" into "disable all".
     */
    async controlBreakpoint(what: "delete" | "enable" | "disable", number: number): Promise<void> {
        this.requireSession();
        await this.daemon.runScriptCommand("breakpointControl", { what, number });
    }

    /**
     * Every IOR and SFR the device defines, with its current value.
     *
     * Worth having because peripheral registers cannot be read through
     * csplus_read_memory at all -- it returns plausible nonsense for the SFR
     * range (see the address guards) and the name is the only reliable way in.
     * This is that list, and it answers "what is this register called" as well as
     * "what does it hold", in one pass instead of one round trip per name.
     */
    async iorList(category?: string): Promise<
        Array<{
            name: string;
            value: string;
            type: string;
            size: string;
            address: string;
            category: string;
        }>
    > {
        this.requireSession();
        const reply = await this.daemon.runScriptCommand(
            "getIorList",
            { category: category ?? "" },
            60_000,
        );
        return (reply.data ?? []) as Array<{
            name: string;
            value: string;
            type: string;
            size: string;
            address: string;
            category: string;
        }>;
    }

    async removeAllBreakpoints(): Promise<void> {
        if (!this.daemon.hasSocket) {
            await this.daemon.runScriptCommand("removeAllBreakpoints");
            return;
        }
        await this.client.send("RemoveAllBreakpoints");
    }

    /**
     * ⚠️ Without the socket this is a DIFFERENT mechanism, not the same one by
     * another route. The Python API has no skip, so it disables each breakpoint
     * in the list: one added afterwards is not covered, and unskipping re-enables
     * every breakpoint -- including any that were deliberately left disabled.
     */
    async skipAllBreakpoints(skip: boolean): Promise<void> {
        if (!this.daemon.hasSocket) {
            await this.daemon.runScriptCommand("skipAllBreakpoints", { skip });
            return;
        }
        await this.client.sendCommand("SkipAllBreakpoints", pyBool(skip));
    }

    /**
     * `debugger.Watch.GetValue` answers with the variable's own display form, not
     * a fixed one: an int as decimal, a pointer as hex, an enum by its name. So
     * the text is parsed rather than assumed, and a value that is not a number at
     * all (a struct, an array) is reported as such instead of arriving as NaN.
     */
    private parseWatchNumber(expression: string, text: string): number {
        const trimmed = text.trim();
        // Number("") is 0, and 0 is finite -- so without this an expression CS+
        // declined to evaluate is reported as a genuine zero. That is the same
        // failure readMemoryBytes guards against on the socket path, and
        // "a whole set of globals reads back as 0" is already a documented
        // symptom (CLAUDE.md 5) rather than something to believe.
        if (trimmed === "") {
            throw new DebugSessionError(
                `CS+ returned an empty value for "${expression}". That is not zero -- ` +
                    "the expression was not evaluated. Check the name, and that the target " +
                    "is halted if this build needs it.",
            );
        }
        const value = /^[+-]?0[xX][0-9a-fA-F]+$/.test(trimmed)
            ? Number.parseInt(trimmed, 16)
            : Number(trimmed);
        if (!Number.isFinite(value)) {
            throw new DebugSessionError(
                `CS+ answered "${trimmed}" for "${expression}", which is not a number. ` +
                    "Aggregates cannot be read as one value -- name a member or an element.",
            );
        }
        return value;
    }

    private async watchValue(expression: string): Promise<string> {
        this.requireSession();
        const reply = await this.daemon.runScriptCommand("watchGet", { expression });
        return (reply.data as { value: string }).value;
    }

    async getExpressionInt(expression: string): Promise<number> {
        if (!this.daemon.hasSocket) {
            return this.parseWatchNumber(expression, await this.watchValue(expression));
        }
        return fromHex(
            await this.client.sendCommand("GetExpressionI", this.requireSession(), expression),
        );
    }

    async getExpressionFloat(expression: string): Promise<number> {
        if (!this.daemon.hasSocket) {
            return this.parseWatchNumber(expression, await this.watchValue(expression));
        }
        return Number(
            await this.client.sendCommand("GetExpressionF", this.requireSession(), expression),
        );
    }

    async setExpressionInt(expression: string, value: number): Promise<void> {
        if (!this.daemon.hasSocket) {
            this.requireSession();
            await this.daemon.runScriptCommand("watchSet", { expression, value });
            return;
        }
        await this.client.sendCommand(
            "SetExpressionI",
            this.requireSession(),
            expression,
            toHex(value),
        );
    }

    async setExpressionFloat(expression: string, value: number): Promise<void> {
        if (!this.daemon.hasSocket) {
            this.requireSession();
            await this.daemon.runScriptCommand("watchSet", { expression, value });
            return;
        }
        await this.client.sendCommand(
            "SetExpressionF",
            this.requireSession(),
            expression,
            String(value),
        );
    }

    async getExpressionInfo(expression: string): Promise<string[]> {
        if (!this.daemon.hasSocket) {
            // Watch.GetValue returns the value and nothing else -- no type, no
            // size, no address. Reporting the value alone would look like a
            // thinner answer of the same kind; it is a different answer, so the
            // one line says which field is which.
            return [`value=${await this.watchValue(expression)}`];
        }
        return parseListReply(
            await this.client.sendCommand("GetExpressionInfo", this.requireSession(), expression),
        );
    }

    /**
     * ⚠️ Needs the socket, and has no `debugger.*` equivalent at all.
     *
     * `Watch.GetValue` gives the value; nothing in the Python API reports a
     * variable's size or type. Checked against the whole `debugger.*` list in the
     * V9.08 CHM, 2026-09-23. So this is a genuine gap rather than something not
     * ported yet, and it fails saying so rather than guessing from the value --
     * a guess here would be wrong for every pointer and every enum.
     */
    async getVariableSize(variable: string): Promise<number> {
        this.requireSession();
        if (!this.daemon.hasSocket) {
            const reply = await this.daemon.runScriptCommand("sizeof", { expression: variable });
            const size = Number.parseInt(String((reply.data as { size: string }).size), 10);
            if (!Number.isFinite(size)) {
                throw new DebugSessionError(`CS+ reported no size for "${variable}".`);
            }
            return size;
        }
        const reply = await this.client.sendCommand(
            "GetVariableSize",
            this.requireSession(),
            variable,
        );
        return Number.parseInt(reply.trim(), 10);
    }

    /**
     * Execution-time measurement.
     *
     * Which timers exist depends on the debug tool: the Simulator offers rich
     * counters, while E1/E2 Lite typically expose only a run-break timer.
     */
    async isTimerSupported(): Promise<boolean> {
        // Session first: with no session at all the useful answer is "start one",
        // not an explanation of which timer this would have been.
        this.requireSession();
        // Without the socket the run-break timer comes from debugger.XTime(),
        // which every debug tool answers. Deliberately NOT debugger.Timer.*: that
        // is the conditional timer -- a measurement between two events you arm
        // yourself -- and answering one with the other would return a plausible
        // number that measures something else (CLAUDE.md 1.2d).
        if (!this.daemon.hasSocket) return true;
        const reply = await this.client.sendCommand("IsTimerSupported", this.requireSession());
        return reply.trim() === "true";
    }

    async listTimers(): Promise<string[]> {
        if (!this.daemon.hasSocket) {
            this.requireSession();
            return [RUN_BREAK_TIMER];
        }
        return parseListReply(await this.client.sendCommand("GetTimers", this.requireSession()));
    }

    async listTimerProviders(): Promise<Record<string, string>> {
        if (!this.daemon.hasSocket) return {};
        return parseMapReply(await this.client.send("GetTimerProviders"));
    }

    async selectTimerProvider(providerId: string): Promise<void> {
        if (!this.daemon.hasSocket) {
            throw new DebugSessionError(
                "Timer providers are an Integration Service feature. Without it the run-break " +
                    `timer ("${RUN_BREAK_TIMER}") is the one available; omit selectProvider.`,
            );
        }
        await this.client.sendCommand("SelectTimerProvider", providerId);
    }

    /**
     * Same four-field shape as the socket's GetTimeMeasurementResult
     * (value, unit, source, overflowed), so the tool does not care which
     * channel answered.
     */
    async getTimeMeasurement(timerName: string): Promise<string[]> {
        if (!this.daemon.hasSocket) {
            this.requireSession();
            if (timerName !== RUN_BREAK_TIMER) {
                throw new DebugSessionError(
                    `Unknown timer "${timerName}". Without the Integration Service only ` +
                        `"${RUN_BREAK_TIMER}" (Go to Break) is available.`,
                );
            }
            const reply = (await this.daemon.runScriptCommand("xtime")).data as {
                value: string;
                isCpuClock: boolean;
                isOverflow: boolean;
            } | null;
            if (!reply) return [];
            return [
                reply.value,
                reply.isCpuClock ? "clock" : "ns",
                "XTime",
                String(reply.isOverflow),
            ];
        }
        return parseListReply(
            await this.client.sendCommand(
                "GetTimeMeasurementResult",
                this.requireSession(),
                timerName,
            ),
        );
    }

    /** ⚠️ Needs the socket; no `debugger.*` equivalent. See getVariableSize. */
    async getVariableType(variable: string): Promise<string> {
        this.requireSession();
        if (!this.daemon.hasSocket) {
            throw new DebugSessionError(
                `A variable's type is not reachable without the Integration Service: the CS+ ` +
                    `Python API reports values, not types. "${variable}" can still be read with ` +
                    "csplus_evaluate_expression.",
            );
        }
        return (
            await this.client.sendCommand("GetVariableType", this.requireSession(), variable)
        ).trim();
    }
}

let shared: DebugSessionManager | null = null;

/** Shared because a debug session is stateful and the emulator is one device. */
export function getDebugSession(config: CsPlusConfig): DebugSessionManager {
    if (!shared) shared = new DebugSessionManager(config);
    return shared;
}

export { DaemonError };
