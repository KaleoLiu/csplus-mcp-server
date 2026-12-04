import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

/**
 * printf-style logging from a running target, via CS+ action events.
 *
 * This is the answer to the problem csplus_observe can only work around: on
 * E1/E2 Lite the expression evaluator refuses every read while the program runs
 * (`E1212294`), so watching a variable meant stopping the target -- which stops
 * its interrupts along with it and measures a machine that is mostly frozen.
 *
 * An action event records the value where the program passes an address and lets
 * it carry on. Observed behaviour:
 *
 *     3s window ->  6 results     6s -> 11     12s -> 21     (~1.7/s, linear)
 *
 * Linear in the window, so it is a real rate and not a truncated buffer, and
 * IsDebugSessionRunning reports running throughout (10 of 10 samples).
 *
 * It is NOT, however, free of any halt at all -- an earlier claim here that the
 * arithmetic ruled that out was comparing against the cost of OUR socket round
 * trip, not against what CS+ does inside its own process. Measured 2026-08-11:
 * pausing with an event armed landed on the event address 4 times out of 4,
 * while pausing without one landed on three different addresses. The debugger
 * does take control there; the stop is just too short to observe. Against
 * halting mode, which freezes interrupts for seconds, this is still the only
 * usable way to watch a value on this hardware.
 *
 * Three behaviours here exist because CS+ is quiet about them:
 *  - Arming while the target runs returns no event number and no error, and
 *    nothing is recorded -- which reads as "that code never ran".
 *  - But no event number does NOT mean no event. Arming a duplicate -- same
 *    address, same expression -- returns None while the existing event stays
 *    armed and recording. So the list is what settles it, and the returned
 *    number is only a hint.
 *  - Draining is destructive. CS+ clears what it returns, so results fetched once
 *    are gone; fetching twice and getting nothing the second time is expected.
 */

export const definition: ToolDefinition = {
    name: "csplus_action_log",
    description:
        "Log a variable every time the program passes an address, WITHOUT stopping it -- the " +
        "one way to watch a value on E1/E2 Lite hardware, where reads during execution are " +
        "refused. Arm an event while halted, continue, then drain the results. Unlike " +
        "csplus_observe's halting mode it does not freeze interrupts for seconds at a time, so " +
        "timing stays close to real -- CS+ does briefly take control at the address, but too " +
        "briefly to observe.",
    inputSchema: {
        action: z
            .enum(["set", "drain", "list", "clear"])
            .describe(
                '"set" arms an event (the target must be halted). "drain" returns everything ' +
                    "recorded so far AND empties the buffer -- results cannot be read twice -- " +
                    "and reports whether the target is still running, which is worth checking " +
                    'rather than assuming. "list" shows the armed events, "clear" removes them all.',
            ),
        address: z
            .string()
            .optional()
            .describe(
                'For "set": where to record, as a symbol ("update_display") or a hex ' +
                    "address. The value is captured each time execution reaches it.",
            ),
        expression: z
            .string()
            .optional()
            .describe(
                'For "set": the variable or expression to record, e.g. "display_level". Up to ten, ' +
                    "comma-separated. Peripheral registers work by name here too.",
            ),
        label: z
            .string()
            .optional()
            .describe(
                'For "set": a string prefixed to every result, so several events can be told ' +
                    'apart in the drained list, e.g. "BL ".',
            ),
    },
    category: "debug",
    annotations: {
        title: "CS+ Action Log",
        readOnlyHint: false,
        idempotentHint: false,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const action = args.action as string;

        try {
            switch (action) {
                case "set": {
                    const address = args.address as string | undefined;
                    const expression = args.expression as string | undefined;
                    if (!address || !expression) {
                        return errorResult(
                            '"set" needs both address and expression: the place to record at, ' +
                                "and what to record.",
                        );
                    }
                    const { number, confirmedByList } = await session.setActionEvent({
                        address,
                        expression,
                        output: args.label as string | undefined,
                    });
                    return jsonResult({
                        action,
                        eventNumber: number,
                        address,
                        expression,
                        ...(confirmedByList
                            ? {
                                  confirmedByList: true,
                                  warning:
                                      "CS+ returned no event number, so this was confirmed by " +
                                      "listing what is armed. An event with this address and " +
                                      "expression is in place -- either the one just created, or " +
                                      'one that was already there. Use action "list" if it ' +
                                      "matters which.",
                              }
                            : {}),
                        note:
                            "Armed. Continue the target (csplus_debug_control continue), let it " +
                            'run, then come back with action "drain". Results accumulate while ' +
                            "it runs and draining empties them.",
                    });
                }

                case "drain": {
                    const results = await session.drainActionEvents();
                    // Report the state rather than assuming it. Recording does not
                    // stop the target -- measured over 12s and 15s runs across
                    // three sessions, drains mid-flight included -- but during one
                    // longer session it was twice found halted at the event
                    // address anyway, and neither draining while running nor a
                    // clobbered register reproduced it. Unexplained, so the
                    // honest thing is to say what is true now instead of
                    // repeating what is usually true.
                    const targetRunning = await session.isRunning().catch(() => null);
                    return jsonResult({
                        action,
                        count: results.length,
                        targetRunning,
                        results,
                        ...(targetRunning === false
                            ? {
                                  halted:
                                      "The target is stopped. Recording does not normally stop " +
                                      "it, so check for a breakpoint it reached -- and continue " +
                                      "it (csplus_debug_control continue) before expecting more " +
                                      "results, since nothing is recorded while it is halted.",
                              }
                            : {}),
                        ...(results.length === 0
                            ? {
                                  note:
                                      "Nothing recorded. Either the program has not reached the " +
                                      "address yet, or the results were already drained (CS+ " +
                                      'clears them on read), or the event never armed -- check "list".',
                              }
                            : {
                                  note: "These results have been consumed; draining again returns only what arrives from now on.",
                              }),
                    });
                }

                case "list": {
                    const events = await session.listActionEvents();
                    return jsonResult({ action, count: events.length, events });
                }

                case "clear": {
                    const removed = await session.clearActionEvents();
                    return jsonResult({ action, removed });
                }

                default:
                    return errorResult(`Unknown action: ${action}`);
            }
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
