import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import { runWithRequestContext } from "../../../src/server/request-context.js";
import * as observe from "../../../src/tools/debug/csplus-observe.js";

/**
 * csplus_observe used to have exactly one strategy -- never stop the target --
 * because the only way to start it again restarted it from reset. On E1/E2 Lite
 * that produced twelve seconds of work and a column of nulls, with the symbols
 * perfectly valid. Now it can stop, read and continue, and the interesting
 * behaviour is when it decides to.
 *
 * The trap being guarded here: switching on any failed read. A misspelled
 * variable would then start halting a running target for no reason at all, and
 * the caller would be told about perturbation caused by their own typo.
 */

const handler = observe.createHandler(loadConfig());

function text(result: Awaited<ReturnType<typeof handler>>): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

const RUNNING_REFUSAL =
    "Failed: E1710090 Failed to read the value of the variable.\n" +
    "[direct cause] User program is running.(E1212294)";

interface Journal {
    suspends: number;
    continues: number;
    resumes: number;
}

/**
 * A fake session that answers reads according to `readsWhileRunning`, so the two
 * kinds of debug tool can both be exercised without hardware.
 */
function stubTarget(options: {
    readsWhileRunning: boolean;
    startsRunning?: boolean;
    failWith?: string;
    /** This one expression is always unknown, whatever the target is doing. */
    unknownSymbol?: string;
}): Journal {
    const journal: Journal = { suspends: 0, continues: 0, resumes: 0 };
    let running = options.startsRunning ?? true;
    let tick = 0;

    const client = {
        sendCommand: async (leader: string, ...rest: string[]) => {
            switch (leader) {
                case "IsDebugSessionRunning":
                    return running ? "running" : "break";
                case "SuspendDebugSession":
                    journal.suspends++;
                    running = false;
                    return "";
                case "ResumeDebugSession":
                    journal.resumes++;
                    running = true;
                    return "";
                case "GetExpressionI":
                    // rest is [sessionId, expression]
                    if (options.unknownSymbol && rest[1] === options.unknownSymbol) {
                        throw new Error("Failed: E1245061 symbol not found");
                    }
                    if (running && !options.readsWhileRunning) {
                        throw new Error(options.failWith ?? RUNNING_REFUSAL);
                    }
                    // A value that moves, so "changed" is meaningful.
                    return (++tick).toString(16);
                case "GetRegister":
                    return "0x142";
                default:
                    return "";
            }
        },
        send: async () => "",
    } as unknown as IsClient;

    const daemon: Partial<CsPlusDaemon> = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () => client,
        runScriptCommand: async (op: string) => {
            if (op === "go") {
                journal.continues++;
                running = true;
            }
            return { seq: 0, ok: true, error: null, execMs: 1 };
        },
    };

    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
    return journal;
}

describe("csplus_observe sampling strategy", () => {
    it("never stops a target whose reads work while running", async () => {
        const journal = stubTarget({ readsWhileRunning: true });

        const result = await handler({
            expressions: ["counter"],
            samples: 3,
            intervalMs: 0,
        });

        expect(result.isError).toBeFalsy();
        expect(journal.suspends).toBe(0);
        expect(journal.continues).toBe(0);
        expect(text(result)).toMatch(/"mode": "running"/);
        expect(text(result)).toMatch(/"changed": true/);
        // Nothing was perturbed, so nothing should be claimed about perturbation.
        expect(text(result)).not.toMatch(/perturbation/);
    });

    it("switches to stop-read-continue when the tool refuses reads during execution", async () => {
        const journal = stubTarget({ readsWhileRunning: false });

        const result = await handler({
            expressions: ["counter", "state"],
            samples: 3,
            intervalMs: 0,
        });

        expect(result.isError).toBeFalsy();
        expect(text(result)).toMatch(/"mode": "halting"/);
        // Three samples, each stopped and started again -- and via continue, not
        // resume, or the series would be three separate runs from reset.
        expect(journal.suspends).toBe(3);
        expect(journal.continues).toBe(3);
        expect(journal.resumes).toBe(0);
        expect(text(result)).toMatch(/refused every read/);
        expect(text(result)).toMatch(/perturbation/);
        // The point of switching: values, not nulls.
        expect(text(result)).toMatch(/"readsFailed": 0/);
    });

    /**
     * On the script channel the refusal arrives from an IronPython exception whose
     * text was never measured, so the daemon names the cause itself -- but only
     * when the target is running and the name resolves. That wording has to start
     * the fallback just as E1212294 does, or the result is a column of nulls.
     */
    it("switches when the daemon names a running refusal on the script channel", async () => {
        const journal = stubTarget({
            readsWhileRunning: false,
            failWith:
                'CS+ rejected "watchGet": READ REFUSED WHILE RUNNING (the target is running ' +
                "and 'counter' resolves; CS+ gave: Could not read the variable.)",
        });

        const result = await handler({ expressions: ["counter"], samples: 2, intervalMs: 0 });

        expect(text(result)).toMatch(/"mode": "halting"/);
        expect(text(result)).toMatch(/"readsFailed": 0/);
        expect(journal.suspends).toBe(2);
    });

    it("does not start halting the target because a symbol name is wrong", async () => {
        const journal = stubTarget({
            readsWhileRunning: false,
            failWith: "Failed: E1245061 symbol not found",
        });

        const result = await handler({
            expressions: ["no_such_variable"],
            samples: 2,
            intervalMs: 0,
        });

        expect(result.isError).toBeFalsy();
        expect(journal.suspends).toBe(0);
        expect(journal.continues).toBe(0);
        expect(text(result)).toMatch(/"mode": "running"/);
        expect(text(result)).toMatch(/No such symbol/);
    });

    it("still switches when one name is wrong and the rest are refused", async () => {
        /**
         * The mixed set is the case the old condition got wrong. It required
         * *every* expression to be refused for the running-target reason, so a
         * single typo -- which fails as "symbol not found" instead -- left the
         * set mixed, the switch never happened, and the correctly spelled
         * expressions all came back null with a note blaming the running target.
         * Measured 2026-08-12: four expressions, one typo, three silently lost.
         */
        const journal = stubTarget({ readsWhileRunning: false, unknownSymbol: "typo" });

        const result = await handler({
            expressions: ["counter", "typo"],
            samples: 2,
            intervalMs: 0,
        });

        expect(result.isError).toBeFalsy();
        expect(text(result)).toMatch(/"mode": "halting"/);
        expect(journal.suspends).toBe(2);

        const payload = JSON.parse(text(result));
        const counter = payload.summary.find(
            (s: { expression: string }) => s.expression === "counter",
        );
        const typo = payload.summary.find((s: { expression: string }) => s.expression === "typo");

        // The valid expression is what the switch was for.
        expect(counter.readsFailed).toBe(0);
        expect(counter.first).not.toBeNull();
        // The typo is still reported as a typo, not as a running-target problem.
        expect(typo.readsFailed).toBe(2);
        expect(typo.note).toMatch(/No such symbol/);
    });

    it("refuses a halted target, and offers continue rather than a restart", async () => {
        stubTarget({ readsWhileRunning: true, startsRunning: false });

        const result = await handler({ expressions: ["counter"], samples: 2, intervalMs: 0 });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/resumeIfHalted/);
        expect(text(result)).toMatch(/carries on from the current PC/);
        expect(text(result)).not.toMatch(/reset/);
    });

    it("continues a halted target instead of restarting it", async () => {
        const journal = stubTarget({ readsWhileRunning: true, startsRunning: false });

        const result = await handler({
            expressions: ["counter"],
            samples: 2,
            intervalMs: 0,
            resumeIfHalted: true,
        });

        expect(result.isError).toBeFalsy();
        expect(journal.continues).toBeGreaterThan(0);
        expect(journal.resumes).toBe(0);
        expect(text(result)).toMatch(/it was not restarted/);
    });
});

describe("csplus_observe cancellation", () => {
    it("stops at a sample boundary, keeps what it took and leaves the target running", async () => {
        const journal = stubTarget({ readsWhileRunning: false });
        const ac = new AbortController();
        let n = 0;
        const result = await runWithRequestContext(
            {
                signal: ac.signal,
                // Cancel after the second sample has been announced.
                progress: () => {
                    if (++n === 2) queueMicrotask(() => ac.abort());
                },
            },
            () => handler({ expressions: ["counter"], samples: 10, intervalMs: 1 }),
        );

        expect(result.isError).toBeFalsy();
        expect(text(result)).toMatch(/"cancelled": true/);
        expect(text(result)).toMatch(/"requestedSamples": 10/);
        // Every halt was paired with a continue: nothing was left stopped.
        expect(journal.suspends).toBe(journal.continues);
        expect(journal.suspends).toBeLessThan(10);
    });
});
