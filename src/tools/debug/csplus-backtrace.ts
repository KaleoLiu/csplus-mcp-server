import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

/**
 * Where the program is, and how it got there.
 *
 * Without this the only way to answer "what function is PC inside" was to read
 * the address, open the .map and find the symbol whose range contains it -- which
 * is what happened during the hardware session on 2026-08-10: thirteen source-line
 * steps went nowhere, and identifying the busy-wait they were stuck in
 * (`sample_adc`, 0x64BC-0x67B2) meant grepping the map by hand.
 *
 * The RL78 caveat is the reason this parses rather than passes through. CS+ marks
 * the point past which unwinding is guesswork by inserting a line into the list --
 * "--- Information below might be inaccurate." -- and every frame after it may be
 * wrong. Presented as a flat list, those frames read as fact.
 */

const INACCURATE_MARKER = /information below might be inaccurate/i;

export const definition: ToolDefinition = {
    name: "csplus_backtrace",
    description:
        "Show the call stack in an open CS+ debug session: which function the program is in " +
        "and what called it, with source file and line per frame. The target must be halted. " +
        "Answers 'how did execution get here', and identifies where PC is without hand-reading " +
        "a map file. On RL78 the frames CS+ marks as unreliable are reported as such.",
    inputSchema: {},
    category: "debug",
    annotations: {
        title: "CS+ Backtrace",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

interface Frame {
    frame: number | null;
    file: string | null;
    function: string | null;
    line: number | null;
    reliable: boolean;
    raw: string;
}

/**
 * CS+ formats a frame as `   0: function.c#update_display()#2423` -- an
 * indented zero-based index, then file, function and line separated by `#`.
 * The manual's example omits the index prefix.
 *
 * The index and the trailing `()` are stripped so `function` is the plain symbol
 * name, which is what csplus_breakpoint, csplus_disassemble and the map all use.
 * Trailing parts can be missing when CS+ knows the file but not the line.
 */
function parseFrame(text: string): Pick<Frame, "file" | "function" | "line"> {
    const parts = text.split("#");
    const line = Number.parseInt(parts[2] ?? "", 10);
    return {
        file: (parts[0] ?? "").replace(/^\s*\d+:\s*/, "").trim() || null,
        function: (parts[1] ?? "").trim().replace(/\(\)$/, "") || null,
        line: Number.isNaN(line) ? null : line,
    };
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async () => {
        const session = getDebugSession(config);

        try {
            const { frames: entries, execMs } = await session.backtrace();

            const frames: Frame[] = [];
            let reliable = true;
            let unreliableFrom: number | null = null;

            for (const entry of entries) {
                if (INACCURATE_MARKER.test(entry.text)) {
                    // Not a frame -- the boundary past which CS+ is guessing.
                    reliable = false;
                    unreliableFrom = frames.length;
                    continue;
                }
                frames.push({
                    frame: entry.number,
                    ...parseFrame(entry.text),
                    reliable,
                    raw: entry.text,
                });
            }

            if (frames.length === 0) {
                return errorResult(
                    "CS+ returned no stack frames. The target may be stopped somewhere with no " +
                        "usable frame -- in startup code before the stack is set up, or in a " +
                        "function compiled without debug information.",
                );
            }

            return jsonResult({
                frames,
                depth: frames.length,
                innermost: frames[0]?.function ?? frames[0]?.raw ?? null,
                // Unwinding is by far the slowest thing on this channel; worth
                // reporting so nobody puts it in a polling loop.
                durationMs: execMs,
                ...(unreliableFrom !== null
                    ? {
                          unreliableFromFrame: unreliableFrom,
                          warning:
                              `CS+ could not unwind reliably past frame ${unreliableFrom}. ` +
                              "Frames from there on are marked reliable:false and may be wrong " +
                              "-- on RL78 the unwinder guesses once it loses the frame chain, " +
                              "which happens in interrupt handlers, in assembly, and in " +
                              "functions the optimiser reshaped. Treat them as hints, not facts.",
                      }
                    : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
