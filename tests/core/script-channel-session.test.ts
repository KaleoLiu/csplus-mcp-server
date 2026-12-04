import { describe, expect, it } from "vitest";
import type { CsPlusConfig } from "../../src/config/types.js";
import type { CsPlusDaemon } from "../../src/core/daemon.js";
import {
    DebugSessionError,
    DebugSessionManager,
    ResumeWaitTimeout,
    RUN_BREAK_TIMER,
} from "../../src/core/debug-session.js";
import { runWithRequestContext } from "../../src/server/request-context.js";

/**
 * The debug session with NO Integration Service.
 *
 * CS+'s Integration Service is an optional component, and a real install can
 * lack it entirely (measured 2026-09-22 on V9.08.00.00 -- `server` is simply not
 * defined, so the 61246 socket never opens). Everything here therefore runs on
 * the daemon's file-based script channel, which needs only `debugger`.
 *
 * These tests cover the paths a live run cannot easily reach: the refusals, the
 * conversions, and the ORDER of the start and stop sequences -- where getting it
 * wrong produces a session that looks open and executes nothing, or a CS+ that
 * gets killed while still holding the emulator.
 *
 * `requireClient` throws the way the real daemon's does when the socket is
 * absent, so any path that reaches for it fails the test loudly instead of
 * silently taking the socket branch.
 */

interface ScriptCall {
    op: string;
    params: Record<string, unknown>;
}

function makeSocketlessSession(
    replies: Record<string, unknown> = {},
    options: { sessionId?: string | null } = {},
): { session: DebugSessionManager; calls: ScriptCall[] } {
    const calls: ScriptCall[] = [];
    const session = new DebugSessionManager({} as CsPlusConfig);
    const fakeDaemon = {
        hasSocket: false,
        hasScriptChannel: true,
        start: async () => undefined,
        status: () => ({ connected: false, integrationService: "unavailable: ..." }),
        requireClient: () => {
            throw new DebugSessionError("the socket was reached for, which is the bug");
        },
        runScriptCommand: async (op: string, params: Record<string, unknown> = {}) => {
            calls.push({ op, params });
            if (op in replies) {
                const reply = replies[op];
                if (reply instanceof Error) throw reply;
                return { seq: calls.length, ok: true, error: null, execMs: 1, data: reply };
            }
            return { seq: calls.length, ok: true, error: null, execMs: 1, data: null };
        },
    } as unknown as CsPlusDaemon;
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    (session as any).daemon = fakeDaemon;
    // biome-ignore lint/suspicious/noExplicitAny: same
    (session as any).sessionId =
        options.sessionId === undefined ? "script-channel" : options.sessionId;
    return { session, calls };
}

/** The ops that establish a session, with the incidental reads filtered out. */
const sessionOps = (calls: ScriptCall[]) =>
    calls.map((c) => c.op).filter((op) => op !== "isRunning" && op !== "ping");

describe("opening a session without the Integration Service", () => {
    it("connects, downloads, and then resets -- in that order", async () => {
        const { session, calls } = makeSocketlessSession(
            { connect: { connected: true } },
            {
                sessionId: null,
            },
        );

        await session.start({ projectPath: "x.mtpj", debugTool: "Simulator" });

        // start() finishes by reporting info(), which asks isRunning -- that is a
        // read, not part of establishing the session.
        expect(sessionOps(calls)).toEqual(["connect", "download", "reset"]);
    });

    /**
     * The reset is not tidiness. Download.LoadModule leaves the PC where it was,
     * while the socket's LaunchDebugSession reset as part of its job -- so without
     * this, `go` runs from wherever the download left off, IsRunning drops straight
     * back to false and the backtrace is empty. Measured on the Simulator,
     * 2026-09-22.
     */
    it("keeps the reset attached to the download, not to connecting", async () => {
        const { session, calls } = makeSocketlessSession(
            { connect: { connected: true } },
            {
                sessionId: null,
            },
        );

        await session.start({ projectPath: "x.mtpj", blockDownload: true });

        expect(sessionOps(calls)).toEqual(["connect"]);
    });
});

describe("a start that fails after connecting", () => {
    /**
     * Connected, then the download failed: no session is recorded, so nothing
     * would ever disconnect -- and the emulator would stay claimed with no session
     * for csplus_debug_stop to end.
     */
    it("releases the debug tool before reporting the failure", async () => {
        const { session, calls } = makeSocketlessSession(
            { connect: { connected: true }, download: new Error("no load module") },
            { sessionId: null },
        );

        await expect(session.start({ projectPath: "x.mtpj" })).rejects.toThrow(/no load module/);

        expect(sessionOps(calls)).toEqual(["connect", "download", "disconnect"]);
    });
});

describe("ending a session without the Integration Service", () => {
    /**
     * There is no Terminatecsplus without the socket, and the fallback is
     * child.kill() -- which is the one move that leaves an E2 Lite claimed until
     * somebody physically replugs it. Disconnecting first is what makes the kill
     * survivable; skipping it is not a cosmetic failure.
     */
    it("disconnects the debug tool rather than leaving it to the process teardown", async () => {
        const { session, calls } = makeSocketlessSession({
            isRunning: { running: false },
            disconnect: { disconnected: true },
        });

        const outcome = await session.stop({ keepCsPlusRunning: true });

        expect(outcome.terminateError).toBeNull();
        expect(calls.map((c) => c.op)).toContain("disconnect");
    });

    /**
     * debugger.Disconnect() reports failure by RETURNING False, like most of this
     * API. Letting that through would report a clean teardown over an emulator
     * that is still claimed.
     */
    it("treats a False disconnect as a failure instead of a clean stop", async () => {
        const { session } = makeSocketlessSession({
            isRunning: { running: false },
            disconnect: { disconnected: false, error: "still connected" },
        });

        const outcome = await session.stop({ keepCsPlusRunning: true });

        expect(outcome.terminateError).toMatch(/did not disconnect/i);
        expect(outcome.terminateError).toMatch(/still connected/);
    });
});

describe("memory over the script channel", () => {
    it("zero-pads, which the socket's own %x reply does not", async () => {
        const { session } = makeSocketlessSession({ readMemory: { bytes: [0x0a, 0xff, 0x00] } });

        expect(await session.readMemory(0x100, 3)).toBe("0aff00");
    });

    /**
     * The bytes are written one at a time here, so a payload whose length does not
     * match the stated length is ambiguous rather than merely odd -- and guessing
     * would write the right bytes to the wrong addresses.
     */
    it("refuses a payload whose length disagrees with the byte count", async () => {
        const { session } = makeSocketlessSession();

        await expect(session.writeMemory(0x100, 4, "a55a")).rejects.toThrow(/8 hex characters/);
    });

    it("splits an accepted payload into individual byte values", async () => {
        const { session, calls } = makeSocketlessSession();

        await session.writeMemory(0xffe00, 2, "A55A");

        expect(calls[0]).toEqual({
            op: "writeMemory",
            params: { address: 0xffe00, bytes: [0xa5, 0x5a] },
        });
    });
});

describe("expressions over the script channel", () => {
    /**
     * Watch.GetValue answers in the variable's own display form -- decimal for an
     * int, hex for a pointer -- so the text is parsed rather than assumed to be
     * one or the other. The socket had two separate commands for this.
     */
    it.each([
        ["42", 42],
        ["0x2a", 42],
        ["-7", -7],
        ["1.5", 1.5],
    ])("reads %s as %s", async (text, expected) => {
        const { session } = makeSocketlessSession({ watchGet: { value: text } });

        expect(await session.getExpressionInt("v")).toBe(expected);
    });

    it("says an aggregate is not a number instead of answering NaN", async () => {
        const { session } = makeSocketlessSession({
            watchGet: { value: "{ a = 1, b = 2 }" },
        });

        await expect(session.getExpressionInt("s")).rejects.toThrow(/not a number/);
    });

    /**
     * Nothing in the CS+ Python API reports a variable's type or size -- checked
     * against the whole debugger.* list in the V9.08 CHM. Guessing from the value
     * would be wrong for every pointer and every enum, so this is a refusal.
     */
    it("refuses a type question rather than inferring one from the value", async () => {
        const { session } = makeSocketlessSession({ watchGet: { value: "42" } });

        await expect(session.getVariableType("v")).rejects.toThrow(/reports values, not types/);
    });

    it("answers a size from WatchOption.Sizeof, never from the value", async () => {
        const { session, calls } = makeSocketlessSession({
            watchGet: { value: "42" },
            sizeof: { expression: "v", size: "4" },
        });

        expect(await session.getVariableSize("v")).toBe(4);
        expect(calls.map((c) => c.op)).toEqual(["sizeof"]);
    });

    it("labels the field it can answer, so a thinner reply is not mistaken for the same one", async () => {
        const { session } = makeSocketlessSession({ watchGet: { value: "42" } });

        expect(await session.getExpressionInfo("v")).toEqual(["value=42"]);
    });
});

describe("breakpoints over the script channel", () => {
    it("refuses a temporary breakpoint instead of quietly leaving a permanent one", async () => {
        const { session } = makeSocketlessSession({ setAddressBreak: { number: 1 } });

        await expect(session.addAddressBreakpoint(0xd8, "", true)).rejects.toThrow(
            /no delete-on-hit/,
        );
    });

    it("sets an ordinary one by address expression", async () => {
        const { session, calls } = makeSocketlessSession({ setAddressBreak: { number: 3 } });

        expect(await session.addAddressBreakpoint(0xd8)).toBe(3);
        expect(calls[0].params).toEqual({ address: "0xd8" });
    });
});

describe("regressions found in review", () => {
    /**
     * start() was given the reset and download() was not, so csplus_debug_control's
     * "download" action re-wrote the image and left the PC where it was -- the
     * measured failure that reset exists to prevent, still live on the other path.
     */
    it("resets after a re-download too, not only when opening the session", async () => {
        const { session, calls } = makeSocketlessSession();

        await session.download();

        expect(sessionOps(calls)).toEqual(["download", "reset"]);
    });

    /**
     * Number("") is 0 and 0 is finite, so an expression CS+ declined to evaluate
     * used to be reported as a genuine zero -- the failure "a whole set of globals
     * reads back as 0" is already a documented symptom.
     */
    it.each(["", "   "])("refuses an empty value %p instead of calling it zero", async (text) => {
        const { session } = makeSocketlessSession({ watchGet: { value: text } });

        await expect(session.getExpressionInt("v")).rejects.toThrow(/not zero/);
    });

    /**
     * `_int` returns None for a .NET value it cannot convert, and that null was
     * typed as number: the "bytes" format reported it as data and a hex dump threw
     * on null.toString().
     */
    it("names the address of a byte CS+ could not give a value for", async () => {
        const { session } = makeSocketlessSession({
            readMemory: { bytes: [0xcb, null, 0x20] },
        });

        await expect(session.readMemoryBytes(0x100, 3)).rejects.toThrow(/0x101/);
    });

    /**
     * This part has one hardware break resource, and execution breakpoints and data
     * watches compete for it -- so quietly substituting CS+'s default for the type
     * the caller asked for makes a later watch fail for an invisible reason.
     */
    it("refuses a breakpoint type rather than silently substituting the default", async () => {
        const { session } = makeSocketlessSession({ setAddressBreak: { number: 1 } });

        await expect(session.addAddressBreakpoint(0xd8, "Software")).rejects.toThrow(
            /no type field/,
        );
    });

    /**
     * Only the resolution failure may become null. A dead daemon reported as "no
     * code at that line" sends the caller looking in the wrong place.
     */
    it("lets an infrastructure failure through instead of calling it a line with no code", async () => {
        const { session } = makeSocketlessSession({
            address: new Error('CS+ exited while running "address".'),
        });

        await expect(session.sourceLineAddress("r_main.c", 64)).rejects.toThrow(/CS\+ exited/);
    });

    /**
     * The target can stop between the isRunning check and the halt -- seen twice.
     * On the script channel the CS+ message is wrapped, so the state is re-read
     * rather than the message pattern-matched.
     */
    it("treats a halt that failed on an already-stopped target as already stopped", async () => {
        const running = [true, false];
        const { session } = makeSocketlessSession({
            isRunning: { running: true },
            stop: new Error('CS+ rejected "stop": something CS+ specific'),
        });
        // First call (the guard) says running; the re-read after the failure says
        // halted, which is exactly the race.
        // biome-ignore lint/suspicious/noExplicitAny: test seam
        (session as any).isRunning = async () => running.shift() ?? false;

        await expect(session.suspend()).resolves.toEqual({ wasRunning: false });
    });

    it("still reports a halt failure when the target really is running", async () => {
        const { session } = makeSocketlessSession({
            isRunning: { running: true },
            stop: new Error('CS+ rejected "stop": something CS+ specific'),
        });

        await expect(session.suspend()).rejects.toThrow(/something CS\+ specific/);
    });
});

describe("run without the Integration Service", () => {
    /**
     * ResumeDebugSession was never ported, so "run" failed outright on this
     * channel -- and with waitForBreak, the tool reported that failure as a run
     * from reset whose wait had expired.
     */
    it("runs as a reset followed by a go", async () => {
        const { session, calls } = makeSocketlessSession();

        await session.resume(false);

        expect(sessionOps(calls)).toEqual(["reset", "go"]);
    });

    it("returns once the target halts, which is what a breakpoint hit looks like", async () => {
        const { session } = makeSocketlessSession({ isRunning: { running: false } });

        await expect(session.resume(true, 2_000)).resolves.toBeUndefined();
    });

    it("gives up with a wait-expiry error the tool can tell apart from a failed run", async () => {
        const { session } = makeSocketlessSession({ isRunning: { running: true } });

        await expect(session.resume(true, 150)).rejects.toBeInstanceOf(ResumeWaitTimeout);
    });
});

describe("the run-break timer over the script channel", () => {
    /**
     * debugger.XTime() is the run-break timer, the same reading the socket's
     * GetTimeMeasurementResult gives. debugger.Timer.* is the CONDITIONAL timer
     * -- a measurement between two events you arm yourself -- and must never
     * answer in its place (CLAUDE.md 1.2d).
     */
    it("reads XTime in the socket's four-field shape", async () => {
        const { session, calls } = makeSocketlessSession({
            xtime: { value: "1506900000", isCpuClock: false, isOverflow: false },
        });

        expect(await session.isTimerSupported()).toBe(true);
        expect(await session.listTimers()).toEqual([RUN_BREAK_TIMER]);
        expect(await session.getTimeMeasurement(RUN_BREAK_TIMER)).toEqual([
            "1506900000",
            "ns",
            "XTime",
            "false",
        ]);
        expect(calls.map((c) => c.op)).toEqual(["xtime"]);
    });

    it("labels a CPU-clock count as clocks, not nanoseconds", async () => {
        const { session } = makeSocketlessSession({
            xtime: { value: "1200", isCpuClock: true, isOverflow: true },
        });

        expect(await session.getTimeMeasurement(RUN_BREAK_TIMER)).toEqual([
            "1200",
            "clock",
            "XTime",
            "true",
        ]);
    });

    it("refuses any other timer name and any provider switch", async () => {
        const { session, calls } = makeSocketlessSession();

        await expect(session.getTimeMeasurement("Timer1")).rejects.toThrow(/Unknown timer/);
        await expect(session.selectTimerProvider("x")).rejects.toThrow(/Integration Service/);
        expect(calls).toEqual([]);
    });
});

describe("cancelling a run that waits for a break", () => {
    it("stops waiting, says the target is still running, and sends nothing to stop it", async () => {
        const { session, calls } = makeSocketlessSession({ isRunning: { running: true } });
        const ac = new AbortController();
        ac.abort();

        await expect(
            runWithRequestContext({ signal: ac.signal }, () => session.resume(true, 60_000)),
        ).rejects.toThrow(/still running/);
        expect(calls.map((c) => c.op)).not.toContain("stop");
    });
});
