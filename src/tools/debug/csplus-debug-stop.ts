import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { probeCsPlusSocket } from "../../core/daemon.js";
import { describeDebugToolRelease, getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_debug_stop",
    description:
        "End the CS+ debug session and shut CS+ down, releasing the project file and the " +
        "emulator. Call this when finished debugging, otherwise builds and flashing will fail " +
        "because CS+ still holds them.",
    inputSchema: {
        keepCsPlusRunning: z
            .boolean()
            .optional()
            .default(false)
            .describe("Close the session but leave CS+ running, so a later start is fast."),
    },
    category: "debug",
    annotations: {
        title: "CS+ Debug Stop",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        try {
            const outcome = await session.stop({
                keepCsPlusRunning: args.keepCsPlusRunning === true,
            });

            // Nothing was terminated, so saying it was is the worst answer
            // available: the caller goes on believing the emulator is free.
            // Measured 2026-08-12 -- this returned "Debug session ended and CS+
            // shut down" while a session held by another process kept running,
            // and the next step was taken on that false footing.
            if (!outcome.hadSession) {
                const socket = await probeCsPlusSocket();
                return jsonResult({
                    sessionEnded: false,
                    hadSession: false,
                    csPlusSocket: socket,
                    debugToolDisconnected: false,
                    warning:
                        socket === "busy"
                            ? "This server held no debug session, so nothing was terminated. A CS+ " +
                              "is running and another process is holding its socket -- most likely " +
                              "whatever opened that session. Only that process can close it " +
                              "cleanly; killing it skips disconnecting the debug tool and leaves " +
                              "the emulator claimed. Stop it the way it documents, then check " +
                              "csplus_flash_info."
                            : socket === "serving"
                              ? "This server held no debug session, so nothing was terminated. A " +
                                "CS+ is listening and answering, so csplus_cleanup can shut it " +
                                "down over the socket, which disconnects the debug tool properly."
                              : "This server held no debug session and no CS+ is listening, so " +
                                "there was nothing to stop. If a build or flash still reports the " +
                                "project as busy, look for a stray process with csplus_cleanup.",
                });
            }

            // Terminating the session is what disconnects the debug tool. If that
            // failed, saying "ended and CS+ shut down" would be the most damaging
            // kind of wrong: the next connection fails and looks like a new fault,
            // when the emulator simply needs unplugging.
            if (outcome.terminateError) {
                return jsonResult({
                    sessionEnded: true,
                    csPlusStopped: outcome.csPlusStopped,
                    ...describeDebugToolRelease(outcome),
                });
            }

            return successResult(
                args.keepCsPlusRunning === true
                    ? "Debug session ended. CS+ is still running and still holds the project."
                    : "Debug session ended and CS+ shut down.",
            );
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
