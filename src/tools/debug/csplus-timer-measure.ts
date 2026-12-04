import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_timer_measure",
    description:
        "Report execution-time measurements from an open CS+ debug session: which timers the " +
        "current debug tool offers and what they last measured. Support varies by tool -- the " +
        "Simulator offers detailed counters, E1/E2 Lite usually only a run-break timer.",
    inputSchema: {
        timerName: z
            .string()
            .optional()
            .describe("Read this timer's result. Omit to just list what is available."),
        selectProvider: z
            .string()
            .optional()
            .describe("Switch to this timer provider first, by provider id."),
    },
    category: "debug",
    annotations: {
        title: "CS+ Timer Measurement",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

/**
 * `GetTimeMeasurementResult` answers with a bare four-field list.
 *
 * Halting 1.5 s after a resume:
 *
 *     ["1506900000", "ns", "Emulator", "false"]
 *      value          unit  source      overflowed
 *
 * 1,506,900,000 ns against a 1500 ms wall-clock wait, so the value is the real
 * elapsed target time rather than anything the host measured. Returning the raw
 * list left the caller to guess which field was which.
 */
function describeMeasurement(fields: string[] | null): {
    value: string;
    unit: string;
    nanoseconds: number | null;
    seconds: number | null;
    source: string;
    overflowed: boolean | null;
    raw: string[];
} | null {
    if (!fields || fields.length === 0) return null;
    const [value = "", unit = "", source = "", overflow = ""] = fields;
    const parsed = Number(value);
    const ns = unit === "ns" && Number.isFinite(parsed) ? parsed : null;
    return {
        value,
        unit,
        nanoseconds: ns,
        seconds: ns === null ? null : ns / 1e9,
        source,
        overflowed: overflow === "" ? null : overflow.toLowerCase() === "true",
        raw: fields,
    };
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);

        try {
            if (args.selectProvider) {
                await session.selectTimerProvider(args.selectProvider as string);
            }

            const supported = await session.isTimerSupported();
            if (!supported) {
                return jsonResult({
                    supported: false,
                    note:
                        "The connected debug tool reports no timer support. On RL78 this is " +
                        "usual for E1/E2 Lite outside a run-break measurement; the Simulator " +
                        "supports more.",
                });
            }

            const [timers, providers] = await Promise.all([
                session.listTimers(),
                // Providers are a global list, so a failure here is not fatal.
                session.listTimerProviders().catch(() => ({})),
            ]);

            const result = args.timerName
                ? await session.getTimeMeasurement(args.timerName as string)
                : null;

            return jsonResult({
                supported: true,
                timers,
                providers,
                ...(args.timerName
                    ? { timer: args.timerName, measurement: describeMeasurement(result) }
                    : {}),
                ...(timers.length === 0
                    ? {
                          note:
                              "No timer is configured. Set one up in CS+ (an event timer, or " +
                              "the run-break timer) before measuring.",
                      }
                    : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
