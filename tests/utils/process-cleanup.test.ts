import { describe, expect, it, vi } from "vitest";
import { type CsPlusProcess, killCsPlusProcesses } from "../../src/utils/process-cleanup.js";

/**
 * The tool for clearing a stuck emulator used to be a reliable way of creating
 * one. `taskkill /F` on a CS+ holding a debug session means CS+ never
 * disconnects the debug tool, and an E2 Lite in that state needs its USB cable
 * physically replugged -- `pnputil /restart-device` is refused without
 * elevation, so there is no software way back. That cost four replugs in one
 * day, and is unrecoverable when nobody is at the bench.
 *
 * So the order is the thing being tested, not just the outcome: ask over the
 * socket, wait, and only kill what is left.
 */

const CONSOLE: CsPlusProcess = { image: "CubeSuite+.exe", pid: 1234, isGui: false };
const GUI: CsPlusProcess = { image: "CubeSuiteW+.exe", pid: 5678, isGui: true };

/** Successive answers from the process scan, the last one repeating. */
function scanner(sequence: CsPlusProcess[][]) {
    let call = 0;
    return async () => sequence[Math.min(call++, sequence.length - 1)];
}

/** Stands in for taskkill: the pids here are invented, so the real one fails. */
const killed = async () => {};

describe("killCsPlusProcesses", () => {
    it("asks over the socket first, and does not kill what leaves on its own", async () => {
        const askToExit = vi.fn(async () => true);

        const result = await killCsPlusProcesses({
            askToExit,
            kill: killed,
            gracefulTimeoutMs: 50,
            listProcesses: scanner([[CONSOLE], []]),
        });

        expect(askToExit).toHaveBeenCalledOnce();
        expect(result.exitedCleanly.map((p) => p.pid)).toEqual([1234]);
        // The point of the change: no force-kill, so CS+ got to disconnect the
        // debug tool on its way out.
        expect(result.killed).toEqual([]);
    });

    it("falls back to killing a CS+ that is not listening", async () => {
        // One that has stopped servicing its socket cannot be reasoned with, and
        // leaving it holding the project and the emulator helps nobody.
        const askToExit = vi.fn(async () => false);

        const result = await killCsPlusProcesses({
            askToExit,
            kill: killed,
            gracefulTimeoutMs: 50,
            listProcesses: scanner([[CONSOLE]]),
        });

        expect(askToExit).toHaveBeenCalledOnce();
        expect(result.exitedCleanly).toEqual([]);
        expect(result.killed.map((p) => p.pid)).toEqual([1234]);
    });

    it("kills one that was asked but stayed", async () => {
        const askToExit = vi.fn(async () => true);

        const result = await killCsPlusProcesses({
            askToExit,
            kill: killed,
            gracefulTimeoutMs: 50,
            listProcesses: scanner([[CONSOLE]]), // never goes away
        });

        expect(result.exitedCleanly).toEqual([]);
        expect(result.killed.map((p) => p.pid)).toEqual([1234]);
    });

    /**
     * The failure this prevents happened. A dashboard was holding a live debug
     * session; the socket serves one client, so the shutdown request from
     * elsewhere timed out exactly as it would for an absent CS+; and a healthy
     * instance was force-killed, which is the one thing that leaves the emulator
     * claimed. "Would not shut down" and "is not there" had looked identical.
     */
    it("does not kill a CS+ that another process is holding", async () => {
        const kill = vi.fn(async () => {});

        const result = await killCsPlusProcesses({
            askToExit: async () => false, // the request never got through
            probeSocket: async () => "busy" as const,
            kill,
            gracefulTimeoutMs: 50,
            listProcesses: scanner([[CONSOLE]]),
        });

        expect(kill).not.toHaveBeenCalled();
        expect(result.killed).toEqual([]);
        expect(result.heldByAnother.map((p) => p.pid)).toEqual([1234]);
    });

    it("kills one nothing is holding, so a genuine stray is still cleared", async () => {
        const kill = vi.fn(async () => {});

        const result = await killCsPlusProcesses({
            askToExit: async () => false,
            probeSocket: async () => "absent" as const,
            kill,
            gracefulTimeoutMs: 50,
            listProcesses: scanner([[CONSOLE]]),
        });

        expect(kill).toHaveBeenCalledWith(1234);
        expect(result.killed.map((p) => p.pid)).toEqual([1234]);
        expect(result.heldByAnother).toEqual([]);
    });

    it("force overrides the holder check, for when the holder is known to be gone", async () => {
        const kill = vi.fn(async () => {});

        const result = await killCsPlusProcesses({
            askToExit: async () => false,
            probeSocket: async () => "busy" as const,
            force: true,
            kill,
            gracefulTimeoutMs: 50,
            listProcesses: scanner([[CONSOLE]]),
        });

        expect(kill).toHaveBeenCalledWith(1234);
        expect(result.heldByAnother).toEqual([]);
    });

    it("leaves the GUI alone, and does not shut anything down for its sake", async () => {
        const askToExit = vi.fn(async () => true);

        const result = await killCsPlusProcesses({
            askToExit,
            kill: killed,
            gracefulTimeoutMs: 50,
            listProcesses: scanner([[GUI]]),
        });

        expect(result.skipped.map((p) => p.pid)).toEqual([5678]);
        expect(result.killed).toEqual([]);
        // Terminatecsplus would close a window someone is working in.
        expect(askToExit).not.toHaveBeenCalled();
    });
});

describe("killCsPlusProcesses and protected pids", () => {
    /**
     * A debug daemon that could not be asked to leave must not be force-killed:
     * a killed CS+ never disconnects its debug tool, which costs an E2 Lite a
     * physical replug.
     */
    it("spares a protected pid and kills the rest", async () => {
        const killed: number[] = [];
        const result = await killCsPlusProcesses({
            listProcesses: async () => [
                { image: "CubeSuite+.exe", pid: 10, isGui: false },
                { image: "CubeSuite+.exe", pid: 20, isGui: false },
            ],
            kill: async (pid) => {
                killed.push(pid);
            },
            protectedPids: [10],
            gracefulTimeoutMs: 0,
        });

        expect(killed).toEqual([20]);
        expect(result.unresponsive?.map((p) => p.pid)).toEqual([10]);
    });

    it("kills it anyway when forced", async () => {
        const killed: number[] = [];
        await killCsPlusProcesses({
            listProcesses: async () => [{ image: "CubeSuite+.exe", pid: 10, isGui: false }],
            kill: async (pid) => {
                killed.push(pid);
            },
            protectedPids: [10],
            force: true,
            gracefulTimeoutMs: 0,
        });

        expect(killed).toEqual([10]);
    });
});
