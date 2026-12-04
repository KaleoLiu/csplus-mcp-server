import { afterEach, describe, expect, it, vi } from "vitest";
import type { CleanupResult, CsPlusProcess } from "../../../src/utils/process-cleanup.js";

/**
 * The tool for clearing a wedged state used to be a reliable way to create one:
 * it force-killed CS+, and a killed CS+ never disconnects its debug tool, which
 * on an E2 Lite means the emulator stays claimed until the USB is replugged.
 *
 * So the two things worth pinning are that it does not kill unless asked, and
 * that when it does force-kill, it says so and says what to check. A silent
 * force-kill is the failure mode.
 *
 * The module is mocked rather than the processes: nothing here runs tasklist or
 * taskkill, and nothing touches the daemon.
 */

const listCsPlusProcesses = vi.hoisted(() => vi.fn());
const killCsPlusProcesses = vi.hoisted(() => vi.fn());
const stop = vi.hoisted(() => vi.fn());
const quitOrphanDaemons = vi.hoisted(() =>
    vi.fn(async () => ({
        quitCleanly: [] as number[],
        unanswered: [] as number[],
        ownedByAnother: [],
    })),
);

vi.mock("../../../src/utils/process-cleanup.js", () => ({
    listCsPlusProcesses,
    killCsPlusProcesses,
}));
// The handler scans the temp directory for daemon mailboxes and writes commands
// into them. Unmocked, a unit test would do that to whatever real daemons happen
// to be on this machine.
vi.mock("../../../src/core/daemon.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../src/core/daemon.js")>();
    return { ...actual, quitOrphanDaemons };
});
vi.mock("../../../src/core/debug-session.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../src/core/debug-session.js")>();
    return {
        // The real wording, so this file pins the same text csplus_debug_stop uses.
        describeDebugToolRelease: actual.describeDebugToolRelease,
        getDebugSession: () => ({ stop }),
    };
});

const { loadConfig } = await import("../../../src/config/config.js");
const cleanup = await import("../../../src/tools/project/csplus-cleanup.js");

const handler = cleanup.createHandler(loadConfig());

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

const CONSOLE: CsPlusProcess = { image: "CubeSuite+.exe", pid: 1234, isGui: false };
const GUI: CsPlusProcess = { image: "CubeSuiteW+.exe", pid: 5678, isGui: true };

function cleanupResult(over: Partial<CleanupResult> = {}): CleanupResult {
    return {
        killed: [],
        skipped: [],
        errors: [],
        exitedCleanly: [],
        heldByAnother: [],
        ...over,
    };
}

afterEach(() => {
    vi.clearAllMocks();
    stop.mockReset();
});

describe("csplus_cleanup", () => {
    it("only lists by default, and kills nothing", async () => {
        listCsPlusProcesses.mockResolvedValue([CONSOLE, GUI]);

        const payload = JSON.parse(textOf(await handler({})));

        expect(payload.processes).toHaveLength(2);
        expect(killCsPlusProcesses).not.toHaveBeenCalled();
        expect(payload.note).toMatch(/kill:true/);
    });

    it("says plainly when nothing is running", async () => {
        listCsPlusProcesses.mockResolvedValue([]);

        const payload = JSON.parse(textOf(await handler({})));

        expect(payload.processes).toEqual([]);
        expect(payload.note).toMatch(/No CS\+ process is running/);
    });

    it("stops the managed daemon before killing anything, so its own stop path runs", async () => {
        stop.mockResolvedValue({});
        killCsPlusProcesses.mockResolvedValue(cleanupResult());

        await handler({ kill: true });

        expect(stop).toHaveBeenCalled();
        expect(killCsPlusProcesses).toHaveBeenCalled();
    });

    it("carries on when the daemon was not running", async () => {
        stop.mockRejectedValue(new Error("No CS+ daemon is running"));
        killCsPlusProcesses.mockResolvedValue(cleanupResult({ exitedCleanly: [CONSOLE] }));

        const result = await handler({ kill: true });

        expect(result.isError).toBeFalsy();
        expect(JSON.parse(textOf(result)).exitedCleanly).toHaveLength(1);
    });

    it("offers the socket shutdown before any kill", async () => {
        stop.mockResolvedValue({});
        killCsPlusProcesses.mockResolvedValue(cleanupResult());

        await handler({ kill: true });

        // askToExit is what makes an orphaned CS+ recoverable: it is
        // cross-process, so even an instance whose parent was killed can be
        // asked to leave cleanly, disconnecting the emulator on its way out.
        expect(killCsPlusProcesses.mock.calls[0][0]).toHaveProperty("askToExit");
        expect(typeof killCsPlusProcesses.mock.calls[0][0].askToExit).toBe("function");
    });

    it("leaves the GUI alone unless includeGui is set", async () => {
        stop.mockResolvedValue({});
        killCsPlusProcesses.mockResolvedValue(cleanupResult({ skipped: [GUI] }));

        const payload = JSON.parse(textOf(await handler({ kill: true })));

        expect(killCsPlusProcesses.mock.calls[0][0].includeGui).toBe(false);
        expect(payload.note).toMatch(/includeGui:true/);
    });

    it("passes includeGui through when asked", async () => {
        stop.mockResolvedValue({});
        killCsPlusProcesses.mockResolvedValue(cleanupResult());

        await handler({ kill: true, includeGui: true });

        expect(killCsPlusProcesses.mock.calls[0][0].includeGui).toBe(true);
    });

    it("says out loud when it had to force-kill, and what to check afterwards", async () => {
        // The important one. A force-kill that reports nothing leaves the caller
        // believing the cleanup worked while the emulator is claimed.
        stop.mockResolvedValue({});
        killCsPlusProcesses.mockResolvedValue(cleanupResult({ killed: [CONSOLE] }));

        const payload = JSON.parse(textOf(await handler({ kill: true })));

        expect(payload.warning).toMatch(/force-killed/);
        expect(payload.warning).toMatch(/csplus_flash_info/);
        expect(payload.warning).toMatch(/E3000204/);
        expect(payload.warning).toMatch(/physically replugged/);
    });

    it("adds no warning when everything exited cleanly", async () => {
        stop.mockResolvedValue({});
        killCsPlusProcesses.mockResolvedValue(cleanupResult({ exitedCleanly: [CONSOLE] }));

        const payload = JSON.parse(textOf(await handler({ kill: true })));

        expect(payload).not.toHaveProperty("warning");
        expect(payload.exitedCleanly).toHaveLength(1);
    });

    it("reports a failure as an error rather than throwing", async () => {
        listCsPlusProcesses.mockRejectedValue(new Error("tasklist is not available"));

        const result = await handler({});

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/tasklist is not available/);
    });
});

describe("csplus_cleanup and its own debug session", () => {
    afterEach(() => vi.clearAllMocks());

    /**
     * Cleanup ends the managed session before looking for strays. If the debug
     * tool failed to disconnect, the emulator is probably still claimed -- and that
     * outcome used to be thrown away, so the reply said nothing about it.
     */
    it("reports a debug tool that failed to disconnect", async () => {
        stop.mockResolvedValue({
            hadSession: true,
            csPlusStopped: true,
            terminateError: "debugger.Disconnect() did not disconnect the debug tool",
        });
        listCsPlusProcesses.mockResolvedValue([]);
        killCsPlusProcesses.mockResolvedValue(cleanupResult());

        const result = await handler({ kill: true });

        expect(textOf(result)).toMatch(/"debugToolDisconnected": false/);
        expect(textOf(result)).toMatch(/probably still claimed/);
    });

    it("says nothing about a session it did not have", async () => {
        stop.mockResolvedValue({ hadSession: false, csPlusStopped: true, terminateError: null });
        listCsPlusProcesses.mockResolvedValue([]);
        killCsPlusProcesses.mockResolvedValue(cleanupResult());

        const result = await handler({ kill: true });

        expect(textOf(result)).not.toMatch(/ownSession/);
    });
});

describe("csplus_cleanup and daemons that cannot be asked over a socket", () => {
    afterEach(() => vi.clearAllMocks());

    /**
     * Without the Integration Service, the clean-exit request and the busy probe
     * are both socket-only, so an orphaned daemon went straight to taskkill /F.
     * One that also cannot be asked over its script channel must be spared and
     * reported instead.
     */
    it("protects an orphaned daemon that did not answer, and says why", async () => {
        stop.mockResolvedValue({ hadSession: false, csPlusStopped: true, terminateError: null });
        quitOrphanDaemons.mockResolvedValue({
            quitCleanly: [],
            unanswered: [1234],
            ownedByAnother: [],
        });
        listCsPlusProcesses.mockResolvedValue([CONSOLE]);
        killCsPlusProcesses.mockResolvedValue(cleanupResult({ unresponsive: [CONSOLE] }));

        const result = await handler({ kill: true });

        const call = killCsPlusProcesses.mock.calls[0][0];
        expect(call.protectedPids).toContain(1234);
        expect(textOf(result)).toMatch(/unresponsiveWarning/);
        expect(textOf(result)).toMatch(/could not be asked to disconnect/);
    });

    it("lets the polite exit count when the script channel did the asking", async () => {
        stop.mockResolvedValue({ hadSession: false, csPlusStopped: true, terminateError: null });
        quitOrphanDaemons.mockResolvedValue({
            quitCleanly: [1234],
            unanswered: [],
            ownedByAnother: [],
        });
        listCsPlusProcesses.mockResolvedValue([CONSOLE]);
        killCsPlusProcesses.mockResolvedValue(cleanupResult({ exitedCleanly: [CONSOLE] }));

        const result = await handler({ kill: true });

        const askToExit = killCsPlusProcesses.mock.calls[0][0].askToExit;
        await expect(askToExit()).resolves.toBe(true);
        expect(textOf(result)).toMatch(/orphanDaemonsAskedToExit/);
    });

    /**
     * Two warnings used to share one key, so the force-kill notice erased the
     * explanation of why another process had been spared.
     */
    it("keeps every warning when several apply at once", async () => {
        stop.mockResolvedValue({ hadSession: false, csPlusStopped: true, terminateError: null });
        listCsPlusProcesses.mockResolvedValue([CONSOLE, GUI]);
        killCsPlusProcesses.mockResolvedValue(
            cleanupResult({ heldByAnother: [CONSOLE], killed: [{ ...CONSOLE, pid: 99 }] }),
        );

        const result = await handler({ kill: true });

        expect(textOf(result)).toMatch(/heldByAnotherWarning/);
        expect(textOf(result)).toMatch(/had to be force-killed/);
    });
});
