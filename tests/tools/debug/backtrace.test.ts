import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as backtrace from "../../../src/tools/debug/csplus-backtrace.js";

/**
 * Two things here are measured rather than assumed:
 *
 *   - The frame string is `   0: function.c#update_display()#2423`. The
 *     manual's example has no index prefix, so parsing to the manual would leave
 *     "0: function.c" as the file name.
 *   - "--- Information below might be inaccurate." arrives as an entry in the
 *     list with Number unset, not as a flag. Filtering it out would leave the
 *     guessed frames after it looking exactly like the solid ones.
 */

const handler = backtrace.createHandler(loadConfig());

function text(result: Awaited<ReturnType<typeof handler>>): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

function stubFrames(frames: Array<{ number: number | null; text: string }>): void {
    const daemon: Partial<CsPlusDaemon> = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () =>
            ({
                sendCommand: async (leader: string) =>
                    leader === "IsDebugSessionRunning" ? "break" : "",
                send: async () => "",
            }) as unknown as IsClient,
        runScriptCommand: async () => ({ seq: 0, ok: true, error: null, execMs: 30, data: frames }),
    };
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
}

describe("csplus_backtrace", () => {
    it("parses the real frame format, index prefix and parens removed", async () => {
        stubFrames([
            { number: 1, text: "   0: function.c#update_display()#2423" },
            { number: 2, text: "   1: r_main.c#main()#147" },
        ]);

        const result = await handler({});
        const payload = JSON.parse(text(result));

        expect(result.isError).toBeFalsy();
        expect(payload.depth).toBe(2);
        expect(payload.frames[0]).toMatchObject({
            file: "function.c",
            function: "update_display",
            line: 2423,
            reliable: true,
        });
        expect(payload.frames[1]).toMatchObject({ file: "r_main.c", function: "main", line: 147 });
        // The symbol name must be usable directly by the other debug tools.
        expect(payload.innermost).toBe("update_display");
    });

    it("marks everything after the inaccuracy notice as unreliable", async () => {
        stubFrames([
            { number: 1, text: "   0: function.c#sample_adc()#812" },
            { number: null, text: "--- Information below might be inaccurate." },
            { number: 2, text: "   1: r_main.c#main()#147" },
        ]);

        const result = await handler({});
        const payload = JSON.parse(text(result));

        // The notice is not a frame.
        expect(payload.depth).toBe(2);
        expect(payload.frames[0].reliable).toBe(true);
        expect(payload.frames[1].reliable).toBe(false);
        expect(payload.unreliableFromFrame).toBe(1);
        expect(text(result)).toMatch(/could not unwind reliably/);
    });

    it("explains an empty stack instead of returning nothing", async () => {
        // Measured: halting at 0x6C9, inside a CC-RL runtime helper with no debug
        // information, returns no frames at all. An empty list would read as a
        // tool failure rather than as where the program happens to be.
        stubFrames([]);

        const result = await handler({});

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/without debug information|startup code/);
    });
});
