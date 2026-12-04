import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession, ResumeWaitTimeout } from "../../core/debug-session.js";
import { IsProtocolError } from "../../core/is-client.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

/**
 * Did resume(waitBreak) fail because the wait ran out -- and only that?
 *
 * Two shapes, one per channel: our own polling deadline (ResumeWaitTimeout), or
 * the socket command itself timing out while CS+ blocked on it, which is-client
 * reports as a "timed out" protocol error and answers by closing the connection.
 * Anything else is a run that failed, not a wait that expired.
 */
function isWaitExpiry(err: unknown): boolean {
    if (err instanceof ResumeWaitTimeout) return true;
    return err instanceof IsProtocolError && /timed out/i.test(err.message);
}

export const definition: ToolDefinition = {
    name: "csplus_debug_control",
    description:
        "Control target execution in an open CS+ debug session: continue, run, pause, reset, " +
        'step, step over or step out. To halt, change something and carry on, use "pause" ' +
        'then "continue" -- note that "run" restarts from reset instead.',
    inputSchema: {
        action: z
            .enum(["continue", "run", "pause", "reset", "step", "stepOver", "stepOut", "download"])
            .describe(
                '"continue" carries on from where the target is halted, keeping RAM, the PC ' +
                    "and everything computed so far -- this is the GUI's Go button, and it is " +
                    "what you want after changing a variable at a breakpoint. " +
                    '"run" RESTARTS the program from reset, so it discards all of that. ' +
                    '"step" continues one source line at a time (or one instruction with ' +
                    'stepInstruction) and steps INTO calls. "stepOver" runs the call on the ' +
                    'current line to completion instead, and "stepOut" runs until the current ' +
                    "function returns -- reach for those when plain step lands you inside a " +
                    'busy-wait or an ADC loop you cannot walk out of. "pause" halts a running ' +
                    'target, "reset" resets it, and "download" re-downloads the load module.',
            ),
        waitForBreak: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                'For "run": block until the target halts. Only use this when a breakpoint is ' +
                    "already set on code the program certainly executes. If nothing is reached " +
                    "the wait expires, and expiring is not free -- it tears down the connection " +
                    "and can leave an E2 Lite needing a physical USB replug (see waitTimeoutMs). " +
                    "To ask whether some code runs at all, do not use this: run with " +
                    "waitForBreak false, wait, then read csplus_debug_status. running:false " +
                    "means the breakpoint was hit, and the socket was never made to wait.",
            ),
        waitTimeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .default(30_000)
            .describe(
                'For "run" with waitForBreak: stop waiting after this long. This is damage ' +
                    "control, not a clean cancel. The 61246 protocol carries no request id, so " +
                    "a reply that arrives late would be matched to the next command and every " +
                    "register and memory read after it would be silently misaligned -- the " +
                    "connection is therefore closed instead. CS+ then never gets to disconnect " +
                    "the debug tool, which on an E2 Lite leaves it wedged (rfp-cli E3000204) " +
                    "until the USB cable is physically replugged. Measured twice, 2026-08-06.",
            ),
        stepInstruction: z
            .boolean()
            .optional()
            .default(false)
            .describe('For "step": step one machine instruction instead of one source line.'),
        file: z
            .string()
            .optional()
            .describe('For "download": a specific image to download. Defaults to the project\'s.'),
    },
    category: "debug",
    annotations: {
        title: "CS+ Debug Control",
        readOnlyHint: false,
        // The "download" action re-writes the target's flash via
        // DownloadLoadmodule, the same effect as csplus_flash_program.
        destructiveHint: true,
        idempotentHint: false,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const action = args.action as string;
        const startedAt = Date.now();

        let timedOutWaiting = false;
        // Set when the timeout turned out to be more than "no breakpoint was hit":
        // CS+ itself stopped answering and the whole connection had to be torn down
        // (see is-client.ts's write() -- a command timeout is now treated as fatal
        // for the connection, because a late reply with no request id to identify it
        // by would otherwise be mismatched to whatever is sent next). Observed with
        // waitForBreak on a target with no reachable breakpoint at all: CS+ can stop
        // servicing the socket for minutes while it free-runs.
        let sessionLost = false;
        /** Pause found the target already stopped -- worth saying, not an error. */
        let alreadyHalted = false;

        try {
            switch (action) {
                case "continue":
                    await session.continueRun();
                    break;
                case "run": {
                    const wait = args.waitForBreak === true;
                    const waitTimeoutMs = (args.waitTimeoutMs as number | undefined) ?? 30_000;
                    if (!wait) {
                        await session.resume(false);
                        break;
                    }
                    try {
                        await session.resume(true, waitTimeoutMs);
                    } catch (err) {
                        // Only a wait that expired is "no breakpoint reached". This
                        // used to catch everything, so a run that failed before
                        // starting -- "run" was not ported to the script channel --
                        // was reported as a run from reset that had timed out.
                        if (!isWaitExpiry(err)) throw err;
                        // No breakpoint was reached in time. Try to halt the target so
                        // the session is left usable rather than free-running -- but if
                        // that itself fails, the connection is gone, not just the wait.
                        timedOutWaiting = true;
                        await session.suspend().catch(() => {
                            sessionLost = true;
                        });
                    }
                    break;
                }
                case "pause":
                    alreadyHalted = !(await session.suspend()).wasRunning;
                    break;
                case "reset":
                    await session.reset();
                    break;
                case "step":
                    await session.stepIn(args.stepInstruction === true);
                    break;
                case "stepOver":
                    await session.stepOver();
                    break;
                case "stepOut":
                    await session.stepOut();
                    break;
                case "download":
                    await session.download(args.file as string | undefined);
                    break;
                default:
                    return errorResult(`Unknown action: ${action}`);
            }

            // Report where the target ended up; PC is the most useful single fact.
            let pc: string | null = null;
            let running: boolean | null = null;
            try {
                running = await session.isRunning();
                if (!running)
                    pc = `0x${(await session.getRegister("pc")).toString(16).toUpperCase()}`;
            } catch {
                // Some debug tools refuse register reads while the target runs -- or,
                // if sessionLost is already true, this is expected to fail too.
                if (timedOutWaiting) sessionLost = true;
            }

            // A lost connection is a failure, not a result with a footnote. Reporting
            // it as success is how "the wait expired and the session was torn down"
            // gets read as "the breakpoint was reached": callers check isError, and
            // pc:null looks like "the tool could not read PC", not "nothing ran".
            if (sessionLost) {
                return errorResult(
                    `"${action}" waited ${Date.now() - startedAt}ms without reaching a ` +
                        "breakpoint, and CS+ stopped answering afterwards, so the connection " +
                        "was closed rather than risk it being out of sync (see is-client.ts). " +
                        "Nothing was observed: the target may still be free-running. This " +
                        "happens when no breakpoint is on code the program actually executes -- " +
                        "CS+ can stop servicing the socket for minutes in that state.\n\n" +
                        "Call csplus_debug_start again to reconnect. If that fails, or if " +
                        "rfp-cli starts returning E3000204, the emulator is wedged: CS+ never " +
                        "got to disconnect the debug tool, and on an E2 Lite only physically " +
                        "replugging the USB cable clears it (-list-tools still shows the serial " +
                        "number in that state, so it looks healthy and is not).\n\n" +
                        "To find out whether some code executes without risking this, run with " +
                        "waitForBreak false, wait, then check csplus_debug_status: running:false " +
                        "means it halted at the breakpoint.",
                );
            }

            return jsonResult({
                action,
                targetState: running === null ? "unknown" : running ? "running" : "halted",
                pc,
                durationMs: Date.now() - startedAt,
                // Worth repeating in every result: a second "run" looks like a
                // continue and is not one, which makes working code look broken.
                ...(action === "run"
                    ? {
                          ranFrom: "reset",
                          note:
                              "This restarted the program from reset. Variables are back at " +
                              "their startup values, so comparing a reading from before this " +
                              'call with one from after measures nothing. Use action "continue" ' +
                              "to carry on from a halt instead -- that keeps RAM and the PC.",
                      }
                    : {}),
                ...(action === "continue" ? { ranFrom: "current PC" } : {}),
                ...(alreadyHalted
                    ? {
                          alreadyHalted: true,
                          note:
                              "The target had already stopped, so nothing needed pausing. It " +
                              "may have reached a breakpoint, or halted between a status check " +
                              "and this call. Read pc above for where it is.",
                      }
                    : {}),
                // sessionLost already returned above, so this is the survivable case:
                // the wait expired but the target was halted successfully.
                ...(timedOutWaiting
                    ? {
                          warning:
                              "No breakpoint was reached before the wait expired; the target " +
                              "was paused where it happened to be. Check that a breakpoint is " +
                              "set on code the program actually executes.",
                      }
                    : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
