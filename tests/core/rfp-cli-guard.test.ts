import { afterEach, describe, expect, it, vi } from "vitest";
import type { CsPlusConfig } from "../../src/config/types.js";
import { getDaemon } from "../../src/core/daemon.js";
import { EmulatorBusyError, RfpCli } from "../../src/core/rfp-cli.js";
import { type ProcessResult, ProcessRunner } from "../../src/utils/process-runner.js";

/**
 * rfp-cli and a CS+ debug session cannot share one E2 Lite. Nothing used to stop
 * a model from opening a session and then, in the same conversation, calling a
 * flash tool -- which sends rfp-cli to put a chip CS+ holds under on-chip debug
 * into serial-programming mode.
 *
 * Nothing here starts a process: the exe path and the process runner are stubbed.
 */

const config = { timeouts: { rfpMs: 5_000 }, consoleCodepage: 950 } as unknown as CsPlusConfig;

function fakeRun(): string[][] {
    const calls: string[][] = [];
    vi.spyOn(RfpCli.prototype, "exePath").mockReturnValue("C:\fake\rfp-cli.exe");
    vi.spyOn(ProcessRunner.prototype, "run").mockImplementation(async (_exe, args) => {
        calls.push(args);
        return {
            stdout: "ok",
            stderr: "",
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
        } as ProcessResult;
    });
    return calls;
}

function setDaemonAlive(alive: boolean): void {
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    (getDaemon(config) as any).child = alive ? { exitCode: null, pid: 4242 } : null;
}

afterEach(() => {
    setDaemonAlive(false);
    vi.restoreAllMocks();
});

describe("rfp-cli while this server's CS+ is up", () => {
    it("refuses an operation that touches the target, before starting rfp-cli", async () => {
        const calls = fakeRun();
        setDaemonAlive(true);

        await expect(
            new RfpCli(config).run(["-device", "RL78", "-tool", "e2l", "-sig"]),
        ).rejects.toBeInstanceOf(EmulatorBusyError);
        expect(calls).toHaveLength(0);
    });

    it("still lists tools, which never touches a target", async () => {
        const calls = fakeRun();
        setDaemonAlive(true);

        await new RfpCli(config).run(["-device", "RL78", "-list-tools"]);

        expect(calls).toHaveLength(1);
    });

    it("runs normally when no CS+ of ours is up", async () => {
        const calls = fakeRun();

        await new RfpCli(config).run(["-device", "RL78", "-tool", "e2l", "-sig"]);

        expect(calls).toHaveLength(1);
    });
});

describe("rfp-cli under concurrent tool calls", () => {
    /** One emulator: a second rfp-cli must not start until the first has finished. */
    it("runs one invocation at a time", async () => {
        vi.spyOn(RfpCli.prototype, "exePath").mockReturnValue("C:\fake\rfp-cli.exe");
        let inFlight = 0;
        let peak = 0;
        vi.spyOn(ProcessRunner.prototype, "run").mockImplementation(async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((r) => setTimeout(r, 30));
            inFlight -= 1;
            return {
                stdout: "",
                stderr: "",
                exitCode: 0,
                timedOut: false,
                durationMs: 30,
            } as ProcessResult;
        });

        const rfp = new RfpCli(config);
        await Promise.all(
            [1, 2, 3].map(() => rfp.run(["-device", "RL78", "-tool", "e2l", "-sig"])),
        );

        expect(peak).toBe(1);
    });
});
