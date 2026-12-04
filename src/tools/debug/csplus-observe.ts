import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import type { DebugSessionManager } from "../../core/debug-session.js";
import { getDebugSession } from "../../core/debug-session.js";
import { currentRequestContext, reportProgress } from "../../server/request-context.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { classifySfrAddress, formatAddress } from "../../utils/address.js";

/**
 * Sample expressions over time while the program runs.
 *
 * There are two ways to do this and which one is correct depends on the debug
 * tool, not on preference:
 *
 *  - **running** -- read without ever stopping the target. Measured on the
 *    Simulator, 2026-08-07: `counter` read 561775, then 7780300 a second later,
 *    with PC read live in between and no suspend anywhere. Nothing is perturbed,
 *    so this is right whenever it works.
 *  - **halting** -- stop, read, carry on. Needed on E1/E2 Lite only while the
 *    project refuses reads during execution: `E1710090 Failed to read the value
 *    of the variable / [direct cause] User program is running (E1212294)`.
 *
 * That refusal is a SETTING, not a hardware limit (measured 2026-08-12,
 * correcting what this comment used to claim). The project ships with
 *
 *     DebuggerProperty-OptionalProperty-AccessMemory-PermitToStopAndRead   No
 *
 * -- the property panel's [Access memory while running] > [Access by stopping
 * execution]. Set it Yes and `running` works on an E2 Lite: 16
 * expressions x 15 samples at 1 Hz gave zero read failures, no halting at all,
 * ~12ms per expression. The old claim blamed the -RRM link option, which is a
 * different feature (for the real RRM function, which this emulator does not
 * have); LinkOptionRrm is still False on the board where running reads work.
 * On E1/E20/E2 Lite CS+ uses the RAM monitor function instead, a pseudo-RRM
 * that reads by halting so briefly nothing observes it.
 *
 * Halting used to be unavailable rather than merely second-best, because the
 * only way to start the target again was `ResumeDebugSession`, which restarts
 * from reset. A halt-read-resume loop therefore produced N independent runs from
 * zero -- plausible numbers describing nothing. `continueRun` (debugger.Go)
 * removed that: RAM, PC and everything computed so far survive, so consecutive
 * samples really are one run. Typically: continue ~370ms,
 * pause ~350ms, so a halting sample costs roughly a second.
 *
 * `auto` takes the first sample the cheap way and switches only if the tool
 * refuses -- so the Simulator keeps its zero-perturbation series and hardware
 * gets data instead of a column of nulls.
 *
 * What halting still costs is real and is reported, not smoothed over: while the
 * target is stopped its interrupts are stopped too. Sampling a panel every second
 * measures a machine that spends a third of its time frozen -- the display refresh
 * ISR stops, and the backlight visibly dims.
 */

const MAX_EXPRESSIONS = 16;
const MAX_SAMPLES = 200;

export const definition: ToolDefinition = {
    name: "csplus_observe",
    description:
        "Watch variables change while the program runs. Samples a set of expressions at an " +
        "interval and returns a series per expression, plus whether each one actually moved. " +
        "Reads without stopping the target where the debug tool allows it -- the Simulator, and " +
        "E1/E2 Lite when the project's AccessMemory-PermitToStopAndRead setting is Yes -- and " +
        "otherwise falls back to stop-read-continue, which HALTS the target for each sample. " +
        "resumeIfHalted also starts a halted target running. The fallback continues from the " +
        "current PC rather than restarting, so the series describes one run.",
    inputSchema: {
        expressions: z
            .array(z.string())
            .min(1)
            .max(MAX_EXPRESSIONS)
            .describe(
                'Variables or expressions to sample, e.g. ["counter", "g_state", "PM2"]. ' +
                    "Peripheral registers work here by name -- this is the correct way to read " +
                    "an SFR, unlike csplus_read_memory.",
            ),
        samples: z
            .number()
            .int()
            .positive()
            .max(MAX_SAMPLES)
            .optional()
            .default(10)
            .describe("How many times to read the set."),
        intervalMs: z
            .number()
            .int()
            .min(0)
            .max(60_000)
            .optional()
            .default(500)
            .describe(
                "Delay between samples. Reads take a few ms each, and a halting sample adds " +
                    "roughly 0.7s of pause and continue, so the real period is longer.",
            ),
        mode: z
            .enum(["auto", "running", "halting"])
            .optional()
            .default("auto")
            .describe(
                '"auto" reads without stopping and switches to stop-read-continue only if the ' +
                    'debug tool refuses reads during execution. "running" never stops the ' +
                    "target, so nothing is perturbed, but on E1/E2 Lite every read fails. " +
                    '"halting" stops for each sample, which is the only way to read on that ' +
                    "hardware -- at the cost of freezing interrupts for ~0.7s per sample.",
            ),
        includePc: z
            .boolean()
            .optional()
            .default(false)
            .describe("Also read PC at each sample. Useful for spotting where a program sits."),
        resumeIfHalted: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "If the target is halted, continue it before sampling. This carries on from " +
                    "the current PC and keeps RAM, so the series starts from wherever the " +
                    "program had got to -- it does not restart it.",
            ),
    },
    category: "debug",
    annotations: {
        title: "CS+ Observe",
        // Not read-only: halting mode stops and continues the CPU for every sample
        // (measured 21.5 s halted out of 50.6 s on a real product, display interrupt
        // frozen), and resumeIfHalted sets a held target running. A client may
        // auto-approve read-only tools; this one changes execution state.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
    },
};

interface Sample {
    atMs: number;
    values: Record<string, number | null>;
    errors: Record<string, string>;
    pc?: string | null;
}

/** A digit string that is plainly an address rather than a variable name. */
function looksLikeAddress(expression: string): number | null {
    const text = expression.trim();
    if (/^0x[0-9a-f]+$/i.test(text)) return Number.parseInt(text.slice(2), 16);
    return null;
}

/**
 * The tool refused because the target is executing -- not because the symbol is
 * wrong. Only this exact cause justifies switching to halting: a misspelled
 * variable would otherwise start stopping the target for no reason.
 */
function refusedBecauseRunning(message: string): boolean {
    // The third form is the daemon naming the cause on the script channel, where
    // the CS+ exception text was never measured -- see _classify_read_failure.
    return /E1212294|user program is running|READ REFUSED WHILE RUNNING/i.test(message);
}

async function readSample(
    session: DebugSessionManager,
    expressions: string[],
    includePc: boolean,
    atMs: number,
): Promise<Sample> {
    const sample: Sample = { atMs, values: {}, errors: {} };
    for (const expression of expressions) {
        try {
            sample.values[expression] = await session.getExpressionInt(expression);
        } catch (err) {
            sample.values[expression] = null;
            sample.errors[expression] = err instanceof Error ? err.message : String(err);
        }
    }
    if (includePc) {
        try {
            sample.pc = formatAddress(await session.getRegister("pc"));
        } catch {
            // Some tools refuse a register read while running; the expression
            // values above are still good.
            sample.pc = null;
        }
    }
    return sample;
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const expressions = args.expressions as string[];
        const samples = (args.samples as number | undefined) ?? 10;
        const intervalMs = (args.intervalMs as number | undefined) ?? 500;
        const includePc = args.includePc === true;
        const mode = (args.mode as "auto" | "running" | "halting" | undefined) ?? "auto";

        // A bare SFR address here would go through the expression evaluator, not
        // ReadMemory, so it is not the silent-wrong-answer case -- but the caller
        // almost certainly meant the register, and the name is what works.
        const addressWarnings = expressions
            .map((e) => ({ expression: e, address: looksLikeAddress(e) }))
            .filter((e): e is { expression: string; address: number } => e.address !== null)
            .map((e) => ({ e, sfr: classifySfrAddress(e.address) }))
            .filter((x) => x.sfr.blocked)
            .map(
                (x) =>
                    `"${x.e.expression}" is the address of a peripheral register ` +
                    `(${formatAddress(x.e.address)}). Pass the register's name instead -- the ` +
                    "expression evaluator resolves SFR names and that is what returns the real value.",
            );

        try {
            let running = await session.isRunning();
            let continuedFirst = false;

            if (!running) {
                if (args.resumeIfHalted !== true) {
                    return errorResult(
                        "The target is halted, so nothing would change between samples. Pass " +
                            "resumeIfHalted: true to continue it first -- that carries on from " +
                            "the current PC and keeps RAM, so the series starts from where the " +
                            "program had got to. If you only wanted the values at this halt, " +
                            "read them once with csplus_evaluate_expression instead.",
                    );
                }
                await session.continueRun();
                continuedFirst = true;
                running = await session.isRunning();
            }

            const startedAt = Date.now();
            const series: Sample[] = [];
            let halting = mode === "halting";
            let switchedToHalting = false;
            let haltedMs = 0;
            // A breakpoint the target keeps hitting turns every "continue" into a
            // few microseconds of running. Worth telling the caller, once.
            let sampledWhileAlreadyHalted = 0;

            let cancelled = false;
            for (let i = 0; i < samples; i++) {
                if (i > 0 && intervalMs > 0) {
                    await new Promise((r) => setTimeout(r, intervalMs));
                }
                // A safe point: every sample leaves the target as it found it, so
                // stopping here keeps the samples already taken and nothing else.
                if (currentRequestContext().signal?.aborted) {
                    cancelled = true;
                    break;
                }
                reportProgress(`sample ${i + 1} of ${samples}`, i, samples);

                if (!halting) {
                    const sample = await readSample(
                        session,
                        expressions,
                        includePc,
                        Date.now() - startedAt,
                    );
                    const failures = Object.values(sample.errors);
                    /**
                     * One refusal is proof enough that this tool will not read
                     * during execution.
                     *
                     * Requiring *every* expression to be refused looked stricter
                     * and was simply wrong: a single misspelled name fails with
                     * "symbol not found" instead, so the set is mixed, the switch
                     * never happens, and every correctly-spelled expression comes
                     * back null with a note blaming the running target. Measured
                     * 2026-08-12 -- four expressions, one of them a typo, and the
                     * other three silently lost.
                     *
                     * Keying on the E1212294 cause rather than on failure in
                     * general is still deliberate, and still does the work the
                     * old condition was reaching for: a bad name alone never
                     * starts stopping a running machine.
                     */
                    const readRefused = failures.some(refusedBecauseRunning);

                    if (!(mode === "auto" && readRefused)) {
                        series.push(sample);
                        continue;
                    }
                    // The tool will not read during execution. Switch and retake
                    // this sample rather than keeping a row of nulls.
                    halting = true;
                    switchedToHalting = true;
                }

                const haltStartedAt = Date.now();
                const wasRunning = await session.isRunning();
                if (wasRunning) {
                    await session.suspend();
                } else {
                    sampledWhileAlreadyHalted++;
                }
                const sample = await readSample(
                    session,
                    expressions,
                    includePc,
                    Date.now() - startedAt,
                );
                if (wasRunning) await session.continueRun();
                haltedMs += Date.now() - haltStartedAt;
                series.push(sample);
            }

            const stillRunning = await session.isRunning().catch(() => null);

            // The question behind almost every use of this tool is "does it move?".
            // Answer it directly rather than leaving it to be eyeballed.
            const summary = expressions.map((expression) => {
                const values = series
                    .map((s) => s.values[expression])
                    .filter((v): v is number => v !== null);
                const failures = series.map((s) => s.errors[expression]).filter(Boolean);
                const failed = failures.length;
                // Distinguish "there is no such symbol" from "the tool would not
                // read it while running". Both come back as a failed read, and
                // guessing between them would send the caller after the wrong fault.
                const unknownSymbol = failures.some((e) => /symbol not found|E1245061/i.test(e));
                return {
                    expression,
                    first: values[0] ?? null,
                    last: values.at(-1) ?? null,
                    min: values.length ? Math.min(...values) : null,
                    max: values.length ? Math.max(...values) : null,
                    distinctValues: new Set(values).size,
                    changed: new Set(values).size > 1,
                    readsFailed: failed,
                    ...(failed === series.length && series.length > 0
                        ? {
                              note: unknownSymbol
                                  ? "No such symbol. It may be static (not visible to the " +
                                    "expression evaluator), optimised away, or spelled " +
                                    "differently -- check csplus_map_analysis for the name."
                                  : failures.every(refusedBecauseRunning)
                                    ? "Every read was refused because the target was running. That " +
                                      "is a project setting rather than a limit of the debug tool: " +
                                      "set AccessMemory-PermitToStopAndRead to Yes (the property " +
                                      "panel's \"Access memory while running > Access by stopping " +
                                      'execution") and reads during execution work with no halting ' +
                                      'at all. Until then, use mode "auto" or "halting".'
                                    : "Every read of this expression failed, and not because the " +
                                      "symbol is unknown. Check the expression against the map.",
                          }
                        : {}),
                };
            });

            return jsonResult({
                samples: series.length,
                ...(cancelled ? { cancelled: true, requestedSamples: samples } : {}),
                intervalMs,
                elapsedMs: Date.now() - startedAt,
                mode: halting ? "halting" : "running",
                targetRunning: stillRunning,
                ...(halting
                    ? {
                          haltedMs,
                          perturbation:
                              `The target was stopped for ${haltedMs}ms of the ` +
                              `${Date.now() - startedAt}ms this took. Its interrupts were ` +
                              "stopped for that time too, so anything driven by them -- display " +
                              "refresh, timers, communication -- ran slower than it normally " +
                              "does. The values are from one continuous run, but the timing is " +
                              "not representative.",
                      }
                    : {}),
                summary,
                series,
                ...(switchedToHalting
                    ? {
                          note:
                              "The debug tool refused every read while the target was running, " +
                              "so sampling switched to stop-read-continue. This is expected on " +
                              "E1/E2 Lite. Each sample continues from the current PC, so the " +
                              "series is still one run.",
                      }
                    : {}),
                ...(continuedFirst
                    ? {
                          resumed:
                              "The target was halted and was continued from its current PC " +
                              "before sampling. RAM and the PC were kept -- it was not restarted.",
                      }
                    : {}),
                ...(sampledWhileAlreadyHalted > 0
                    ? {
                          warning:
                              `${sampledWhileAlreadyHalted} of ${series.length} samples found ` +
                              "the target already halted, so they were not continued afterwards " +
                              "either. It is probably stopping at a breakpoint every time -- " +
                              "clear breakpoints with csplus_breakpoint before observing.",
                      }
                    : {}),
                ...(stillRunning === false && sampledWhileAlreadyHalted === 0
                    ? {
                          endedHalted:
                              "The target is not running at the end: it hit a breakpoint or " +
                              "stopped on its own part-way through.",
                      }
                    : {}),
                ...(addressWarnings.length ? { addressWarnings } : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
