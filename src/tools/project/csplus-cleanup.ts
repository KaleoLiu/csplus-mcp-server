import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    probeCsPlusSocket,
    quitOrphanDaemons,
    terminateCsPlusOverSocket,
} from "../../core/daemon.js";
import { describeDebugToolRelease, getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { killCsPlusProcesses, listCsPlusProcesses } from "../../utils/process-cleanup.js";

export const definition: ToolDefinition = {
    name: "csplus_cleanup",
    description:
        "List and optionally terminate stray CS+ processes. A CS+ instance holds the project " +
        "file and the emulator exclusively, so one left behind by a timed-out operation blocks " +
        "all later builds, flashing and debugging. Use this when a tool reports the project or " +
        "emulator as busy.",
    inputSchema: {
        kill: z
            .boolean()
            .optional()
            .default(false)
            .describe("Terminate the console instances found. Omit to only report them."),
        includeGui: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Also terminate CubeSuiteW+.exe. That is probably a CS+ window the user has " +
                    "open, so unsaved work would be lost.",
            ),
        force: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Kill a CS+ even when another process is holding its socket. That process is " +
                    "normally the only one that can close its session cleanly, and killing it " +
                    "leaves the emulator claimed -- on an E2 Lite, needing a physical USB " +
                    "replug. Use this only when the holder is known to be gone.",
            ),
    },
    category: "project",
    annotations: {
        title: "CS+ Cleanup",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        try {
            if (!args.kill) {
                const processes = await listCsPlusProcesses();
                return jsonResult({
                    processes,
                    note:
                        processes.length === 0
                            ? "No CS+ process is running."
                            : "Call again with kill:true to terminate the console instances. " +
                              "GUI instances are left alone unless includeGui is set.",
                });
            }

            // Shut the managed daemon down first so its own stop path runs and it
            // is not counted as a stray process. Keep the outcome: if disconnecting
            // the debug tool failed, that is the one thing still worth knowing
            // after a cleanup, and it used to be discarded here.
            const stopOutcome = await getDebugSession(config)
                .stop()
                .catch(() => null);
            const ownSession =
                stopOutcome?.hadSession === true
                    ? { ownSession: describeDebugToolRelease(stopOutcome) }
                    : {};

            // Anything still standing was started by some other process -- a
            // previous server that was killed, most likely. It is unreachable
            // through the session manager but not through its socket, and that
            // distinction decides whether the emulator survives this call.
            // Daemons with no socket to be asked through are asked through their
            // script channel instead -- and any that cannot be asked are protected
            // from the kill below. Without this, on an install with no Integration
            // Service, every orphaned daemon went straight to taskkill /F.
            const orphans = await quitOrphanDaemons();
            const result = await killCsPlusProcesses({
                includeGui: args.includeGui === true,
                askToExit: async () =>
                    (await terminateCsPlusOverSocket()) || orphans.quitCleanly.length > 0,
                probeSocket: probeCsPlusSocket,
                force: args.force === true,
                protectedPids: [
                    ...orphans.unanswered,
                    ...orphans.ownedByAnother.map((o) => o.csplusPid),
                ],
            });

            return jsonResult({
                ...ownSession,
                exitedCleanly: result.exitedCleanly,
                killed: result.killed,
                skipped: result.skipped,
                heldByAnother: result.heldByAnother,
                ...(result.unresponsive?.length ? { unresponsive: result.unresponsive } : {}),
                ...(orphans.quitCleanly.length > 0
                    ? { orphanDaemonsAskedToExit: orphans.quitCleanly }
                    : {}),
                ...(orphans.ownedByAnother.length > 0
                    ? { daemonsOwnedByAnotherServer: orphans.ownedByAnother }
                    : {}),
                errors: result.errors,
                // Several warnings can apply at once, so each has its own key. They
                // used to share one, and a later one silently replaced an earlier
                // one -- a force-kill notice erased why something else was spared.
                ...(result.heldByAnother.length > 0
                    ? {
                          heldByAnotherWarning:
                              `${result.heldByAnother.length} process(es) were left running: a ` +
                              "CS+ is there and answering nobody, because another process holds " +
                              "its socket. That is what a healthy instance in use by something " +
                              "else looks like -- the socket serves one client, so a shutdown " +
                              "request from here times out exactly as an absent CS+ would. " +
                              "Only the holder can close that session cleanly; killing it skips " +
                              "disconnecting the debug tool and leaves the emulator claimed. " +
                              "Stop the holder the way it documents, or pass force:true if it is " +
                              "known to be gone.",
                      }
                    : {}),
                ...(result.unresponsive?.length
                    ? {
                          unresponsiveWarning:
                              `${result.unresponsive.length} CS+ debug daemon(s) were left ` +
                              "running: they could not be asked to disconnect and exit -- an " +
                              "orphan that did not answer its script channel, or one another " +
                              "live MCP server owns. Killing one skips disconnecting its debug " +
                              "tool and leaves the emulator claimed. Stop the owning server with " +
                              "csplus_debug_stop, or pass force:true if it is known to be gone.",
                      }
                    : {}),
                ...(result.killed.length > 0
                    ? {
                          warning:
                              `${result.killed.length} process(es) had to be force-killed: they ` +
                              "were not listening on the CS+ socket, or would not shut down " +
                              "through it. A killed CS+ never disconnects its debug tool, so if " +
                              "one of them held a debug session the emulator is now claimed. " +
                              "Check with csplus_flash_info -- on an E2 Lite, E3000204 means the " +
                              "USB cable has to be physically replugged, as there is no software " +
                              "reset for it without administrator rights.",
                      }
                    : {}),
                ...(result.skipped.length > 0
                    ? {
                          note: "GUI instances were left running. Pass includeGui:true to close those too.",
                      }
                    : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
