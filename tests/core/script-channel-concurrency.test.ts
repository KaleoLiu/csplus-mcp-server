import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CsPlusConfig } from "../../src/config/types.js";
import { CsPlusDaemon } from "../../src/core/daemon.js";

/**
 * The script channel is a single-slot mailbox: one command.json the daemon
 * script polls, one reply.json it writes. The MCP SDK runs tool calls
 * concurrently, so unserialised callers overwrite each other -- the loop only
 * ever sees the last command renamed into place, and a reply can be replaced
 * before its caller reads it.
 *
 * This emulates the IronPython loop in daemon.ts with the same rules (poll every
 * 100 ms, act only on `seq > last_seq`, one reply file) and drives the real
 * runScriptCommand against it, so the race is reproduced rather than described.
 */

interface Harness {
    daemon: CsPlusDaemon;
    stop: () => void;
}

function startEmulatedLoop(): Harness {
    const dir = mkdtempSync(join(tmpdir(), "csplus-mailbox-test-"));
    const cmdPath = join(dir, "command.json");
    const respPath = join(dir, "reply.json");
    let lastSeq = 0;

    const timer = setInterval(() => {
        if (!existsSync(cmdPath)) return;
        let req: { seq: number; op: string; [k: string]: unknown };
        try {
            req = JSON.parse(readFileSync(cmdPath, "utf-8"));
        } catch {
            return; // a torn read; the real loop retries on the next tick too
        }
        if (req.seq <= lastSeq) return;
        lastSeq = req.seq;
        writeFileSync(
            respPath,
            JSON.stringify({
                seq: req.seq,
                ok: true,
                error: null,
                execMs: 0,
                data: { echo: req.n },
            }),
        );
    }, 100);

    const daemon = new CsPlusDaemon({} as CsPlusConfig);
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const d = daemon as any;
    d.child = { exitCode: null, pid: 1 };
    d.cmdPath = cmdPath;
    d.respPath = respPath;

    return {
        daemon,
        stop: () => {
            clearInterval(timer);
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

describe("script channel under concurrent tool calls", () => {
    let harness: Harness | null = null;
    afterEach(() => {
        harness?.stop();
        harness = null;
    });

    /**
     * The hazard itself, kept as a test so the reason for the queue cannot quietly
     * stop being true: the unserialised path drops commands.
     */
    it("drops commands when callers are not serialised (the bug)", async () => {
        harness = startEmulatedLoop();
        // biome-ignore lint/suspicious/noExplicitAny: calling the unqueued path directly
        const raw = (harness.daemon as any).runScriptCommandNow.bind(harness.daemon);

        const outcomes = await Promise.allSettled(
            [1, 2, 3, 4, 5].map((n) => raw("echo", { n }, 1_500)),
        );

        const lost = outcomes.filter((o) => o.status === "rejected").length;
        expect(lost).toBeGreaterThan(0);
    });

    it("answers every caller, each with its own reply, when serialised", async () => {
        harness = startEmulatedLoop();

        const replies = await Promise.all(
            [1, 2, 3, 4, 5].map((n) => harness?.daemon.runScriptCommand("echo", { n }, 3_000)),
        );

        expect(replies.map((r) => (r?.data as { echo: number }).echo)).toEqual([1, 2, 3, 4, 5]);
    });

    it("keeps serving the queue after one caller fails", async () => {
        harness = startEmulatedLoop();
        // biome-ignore lint/suspicious/noExplicitAny: make one command time out
        const d = harness.daemon as any;
        const realRespPath = d.respPath;

        d.respPath = join(tmpdir(), "csplus-mailbox-nowhere.json"); // replies never arrive
        const failing = harness.daemon.runScriptCommand("echo", { n: 0 }, 400);
        const after = failing
            .catch(() => undefined)
            .then(() => {
                d.respPath = realRespPath;
                return harness?.daemon.runScriptCommand("echo", { n: 9 }, 3_000);
            });

        await expect(failing).rejects.toThrow(/did not answer/);
        expect(((await after)?.data as { echo: number }).echo).toBe(9);
    });
});
