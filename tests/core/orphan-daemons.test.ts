import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { quitOrphanDaemons } from "../../src/core/daemon.js";

/**
 * Without the Integration Service there is no socket to ask an orphaned daemon
 * to leave, and csplus_cleanup's only remaining move was taskkill /F -- which
 * costs an E2 Lite a physical replug. The script channel can ask instead, but it
 * must tell an orphan apart from a daemon another live session is using, which is
 * what each daemon's owner.json records.
 *
 * Everything here runs in a private directory with injected liveness: nothing
 * looks at real processes or at the real temp directory.
 */

const SERVER_DEAD = 111;
const SERVER_ALIVE = 222;
const CSPLUS = 333;

let root = "";
const loops: NodeJS.Timeout[] = [];

afterEach(() => {
    for (const t of loops.splice(0)) clearInterval(t);
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
});

function daemonDir(owner: { serverPid: number; csplusPid: number | null } | null): string {
    if (!root) root = mkdtempSync(join(tmpdir(), "csplus-orphan-test-"));
    const dir = join(root, `csplus-daemon-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir);
    if (owner) writeFileSync(join(dir, "owner.json"), JSON.stringify(owner));
    return dir;
}

/** The daemon script's loop rules: act on seq > last_seq, one reply file. */
function answer(dir: string): string[] {
    const seen: string[] = [];
    let lastSeq = 0;
    loops.push(
        setInterval(() => {
            const cmd = join(dir, "command.json");
            if (!existsSync(cmd)) return;
            let req: { seq: number; op: string };
            try {
                req = JSON.parse(readFileSync(cmd, "utf-8"));
            } catch {
                // Windows can refuse the read while the rename lands (EBUSY/EPERM).
                // The real loop retries on its next poll; so does this one.
                return;
            }
            if (req.seq <= lastSeq) return;
            lastSeq = req.seq;
            seen.push(req.op);
            writeFileSync(join(dir, "reply.json"), JSON.stringify({ seq: req.seq, ok: true }));
        }, 20),
    );
    return seen;
}

const alive = (pids: number[]) => (pid: number) => pids.includes(pid);

describe("quitOrphanDaemons", () => {
    it("asks an orphan to disconnect, then to quit -- in that order", async () => {
        const dir = daemonDir({ serverPid: SERVER_DEAD, csplusPid: CSPLUS });
        const seen = answer(dir);

        const report = await quitOrphanDaemons({ tmp: root, isAlive: alive([CSPLUS]) });

        expect(seen).toEqual(["disconnect", "quit"]);
        expect(report.quitCleanly).toEqual([CSPLUS]);
    });

    /**
     * The file channel has no "busy" signal the way the socket does. Without the
     * owner record, cleaning up orphans would also quit a daemon another live
     * session is in the middle of using.
     */
    it("leaves a daemon alone when the server that started it is still alive", async () => {
        const dir = daemonDir({ serverPid: SERVER_ALIVE, csplusPid: CSPLUS });

        const report = await quitOrphanDaemons({
            tmp: root,
            isAlive: alive([SERVER_ALIVE, CSPLUS]),
        });

        expect(existsSync(join(dir, "command.json"))).toBe(false);
        expect(report.ownedByAnother).toEqual([{ csplusPid: CSPLUS, serverPid: SERVER_ALIVE }]);
    });

    /**
     * The common case in practice: libuv's job object reaps CS+ when the server
     * dies, leaving the directory behind. Nothing can use it again, so it goes.
     */
    it("removes the directory of a daemon whose CS+ and server are both gone", async () => {
        const dir = daemonDir({ serverPid: SERVER_DEAD, csplusPid: CSPLUS });

        const report = await quitOrphanDaemons({ tmp: root, isAlive: alive([]) });

        expect(existsSync(dir)).toBe(false);
        expect(report).toEqual({ quitCleanly: [], unanswered: [], ownedByAnother: [] });
    });

    it("keeps that directory while the server that owns it is still alive", async () => {
        const dir = daemonDir({ serverPid: SERVER_ALIVE, csplusPid: CSPLUS });

        await quitOrphanDaemons({ tmp: root, isAlive: alive([SERVER_ALIVE]) });

        expect(existsSync(dir)).toBe(true);
    });

    it("reports an orphan that does not answer, so it can be protected from a kill", async () => {
        daemonDir({ serverPid: SERVER_DEAD, csplusPid: CSPLUS });

        const report = await quitOrphanDaemons({
            tmp: root,
            isAlive: alive([CSPLUS]),
            replyTimeoutMs: 200,
        });

        expect(report.unanswered).toEqual([CSPLUS]);
    });

    it("skips a directory with no owner record rather than guessing", async () => {
        const dir = daemonDir(null);

        const report = await quitOrphanDaemons({ tmp: root, isAlive: alive([CSPLUS]) });

        expect(existsSync(join(dir, "command.json"))).toBe(false);
        expect(report.quitCleanly).toEqual([]);
    });
});
