import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as debugStop from "../../../src/tools/debug/csplus-debug-stop.js";

/**
 * This lived in observe.test.ts, which is where csplus_debug_stop's only
 * coverage sat until this split -- unfindable by filename, and counted as
 * untested by anyone auditing coverage that way.
 */

function text(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

/** A session whose TerminateDebugSession fails with the given message. */
function sessionThatFailsTerminateWith(message: string): { stopped: () => boolean } {
    let stopped = false;
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.sessionId = "0";
    session.daemon = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () =>
            ({
                sendCommand: async (leader: string) => {
                    if (leader === "IsDebugSessionRunning") return "break";
                    if (leader === "TerminateDebugSession") throw new Error(message);
                    return "";
                },
                send: async () => "",
            }) as unknown as IsClient,
        stop: async () => {
            stopped = true;
        },
    } as unknown as CsPlusDaemon;
    return { stopped: () => stopped };
}

describe("ending a session that would not terminate", () => {
    it("reports the emulator may be wedged instead of claiming a clean shutdown", async () => {
        // Measured 2026-08-10: TerminateDebugSession failed, CS+ was shut down
        // anyway, and the tool answered "Debug session ended and CS+ shut down."
        // The E2 Lite was left claimed and needed a physical replug -- which then
        // looked like a new hardware fault rather than the consequence it was.
        let stopped = false;
        // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
        const session = getDebugSession(loadConfig()) as any;
        session.sessionId = "0";
        session.daemon = {
            hasSocket: true,
            hasScriptChannel: true,
            requireClient: () =>
                ({
                    sendCommand: async (leader: string) => {
                        if (leader === "IsDebugSessionRunning") return "break";
                        if (leader === "TerminateDebugSession") {
                            throw new Error("Failed: E1710002 the debug tool is busy");
                        }
                        return "";
                    },
                    send: async () => "",
                }) as unknown as IsClient,
            stop: async () => {
                stopped = true;
            },
        } as unknown as CsPlusDaemon;

        const stopHandler = debugStop.createHandler(loadConfig());
        const result = await stopHandler({});

        expect(stopped).toBe(true);
        expect(text(result)).toMatch(/never disconnected the debug tool/);
        expect(text(result)).toMatch(/E3000204/);
        expect(text(result)).not.toMatch(/ended and CS\+ shut down/);
    });

    /**
     * "Already disconnected" is the opposite situation, and the warning above was
     * being issued for it too. Telling someone the emulator is probably claimed
     * and may need a physical replug, when nothing is claiming it, gets a cable
     * pulled for no reason -- and on a bench nobody is standing at, that turns a
     * non-event into a lost session.
     */
    it("does not cry wedge when the tool was already disconnected", async () => {
        const session = sessionThatFailsTerminateWith(
            "Failed: E1710118 Failed to disconnect the debugger.\n" +
                "[direct cause] Already disconnected.(C0602001)",
        );

        const result = await debugStop.createHandler(loadConfig())({});
        const payload = JSON.parse(text(result));

        expect(session.stopped()).toBe(true);
        expect(payload.debugToolDisconnected).toBe(true);
        expect(payload.note).toMatch(/nothing was left claimed/);
        expect(payload.note).toMatch(/No replug is implied/);
        // The alarming half must not appear at all.
        expect(text(result)).not.toMatch(/E3000204/);
        expect(text(result)).not.toMatch(/probably still claimed/);
    });

    it("still reports the real reason, so the benign case is not a catch-all", async () => {
        const session = sessionThatFailsTerminateWith("Failed: E1710002 the debug tool is busy");

        const result = await debugStop.createHandler(loadConfig())({});
        const payload = JSON.parse(text(result));

        expect(session.stopped()).toBe(true);
        expect(payload.debugToolDisconnected).toBe(false);
        expect(payload.warning).toMatch(/E3000204/);
    });
});
