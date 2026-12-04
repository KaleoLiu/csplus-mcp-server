import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as breakpoint from "../../../src/tools/debug/csplus-breakpoint.js";

/**
 * Data breakpoints go through the script channel because BreakCondition is an
 * object, which the socket cannot carry -- its only breakpoint command takes a
 * bare address and breaks on execution.
 *
 * Observed: a write watch on task_state
 * halted within ~155ms every time, and the backtrace named
 * `main (r_main.c:142)` -- which is exactly `task_state = DISP_TASK;`. With
 * watchValue 4 it took 1424ms instead, stopping only on that value.
 *
 * Like every other script-channel call in CS+, Set reports refusal by returning
 * rather than raising, and here refusal is ordinary: data breakpoints consume
 * hardware break resources and RL78 devices have very few.
 */

const handler = breakpoint.createHandler(loadConfig());

function text(result: Awaited<ReturnType<typeof handler>>): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

function stub(setReturns: unknown): { requests: Array<Record<string, unknown>> } {
    const requests: Array<Record<string, unknown>> = [];
    const daemon: Partial<CsPlusDaemon> = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () =>
            ({
                sendCommand: async (leader: string) =>
                    leader === "IsDebugSessionRunning" ? "break" : "",
                send: async () => "",
            }) as unknown as IsClient,
        runScriptCommand: async (op: string, params?: Record<string, unknown>) => {
            requests.push({ op, ...params });
            return {
                seq: 0,
                ok: true,
                error: null,
                execMs: 5,
                data: op === "setDataBreak" ? setReturns : [],
            };
        },
    };
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
    return { requests };
}

describe("csplus_breakpoint watch", () => {
    it("maps watchOn to the BreakType CS+ expects", async () => {
        for (const [watchOn, breakType] of [
            ["write", "Write"],
            ["read", "Read"],
            ["access", "Access"],
        ]) {
            const { requests } = stub({ number: 1, raw: "1" });
            const result = await handler({
                action: "watch",
                address: "task_state",
                watchOn,
            });
            expect(result.isError, watchOn).toBeFalsy();
            const set = requests.find((r) => r.op === "setDataBreak");
            expect(set?.breakType, watchOn).toBe(breakType);
        }
    });

    it("passes a value condition through, and null when there is none", async () => {
        const withValue = stub({ number: 2, raw: "2" });
        await handler({ action: "watch", address: "task_state", watchValue: 4 });
        expect(withValue.requests.find((r) => r.op === "setDataBreak")?.data).toBe(4);

        const without = stub({ number: 3, raw: "3" });
        await handler({ action: "watch", address: "task_state" });
        // null, not undefined: the script reads it as "no data condition".
        expect(without.requests.find((r) => r.op === "setDataBreak")?.data).toBeNull();
    });

    it("explains a refused watch in terms of the resource it ran out of", async () => {
        stub({ number: null, raw: "None" });

        const result = await handler({ action: "watch", address: "task_state" });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/hardware break resources/);
    });

    it("needs something to watch", async () => {
        stub({ number: 1, raw: "1" });

        const result = await handler({ action: "watch" });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/give the variable/);
    });

    it("points at the backtrace, which is what makes the halt useful", async () => {
        stub({ number: 1, raw: "1" });

        const result = await handler({ action: "watch", address: "task_state" });

        expect(text(result)).toMatch(/csplus_backtrace/);
        // The wait that tears the connection down must not be suggested here.
        expect(text(result)).toMatch(/Do not use run with waitForBreak/);
    });
});
