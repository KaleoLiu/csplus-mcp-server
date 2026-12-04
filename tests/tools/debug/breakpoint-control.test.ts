import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as breakpoint from "../../../src/tools/debug/csplus-breakpoint.js";

/**
 * Removing one breakpoint instead of all of them is not a convenience on this
 * hardware. On an E2 Lite there is exactly one
 * hardware break resource, and the two kinds compete for it:
 *
 *   watch alone                            ok
 *   execution break while the watch is set REFUSED
 *   execution break alone                  ok
 *   watch while the execution break is set REFUSED
 *   delete the execution break, then watch ok
 *
 * The API behind it is easy to misuse in one specific way: Delete, Enable and
 * Disable apply to EVERY breakpoint when called without a number, and report
 * failure by returning False rather than raising.
 */

const bp = breakpoint.createHandler(loadConfig());

function text(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

function stub(options: { iors?: unknown[]; controlFails?: string } = {}): {
    ops: Array<Record<string, unknown>>;
} {
    const ops: Array<Record<string, unknown>> = [];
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
            ops.push({ op, ...params });
            if (op === "breakpointControl" && options.controlFails) {
                throw new Error(options.controlFails);
            }
            return {
                seq: 0,
                ok: true,
                error: null,
                execMs: 1,
                data: op === "getIorList" ? (options.iors ?? []) : [],
            };
        },
    };
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
    return { ops };
}

describe("csplus_breakpoint delete / enable / disable", () => {
    it.each(["delete", "enable", "disable"])("routes %s with its number", async (action) => {
        const { ops } = stub();

        const result = await bp({ action, number: 2 });

        expect(result.isError).toBeFalsy();
        expect(ops).toContainEqual({ op: "breakpointControl", what: action, number: 2 });
    });

    it.each([
        "delete",
        "enable",
        "disable",
    ])("refuses %s without a number rather than hitting them all", async (action) => {
        // CS+ treats an omitted number as every breakpoint. Passing that
        // through would turn "disable this one" into "disable the lot".
        const { ops } = stub();

        const result = await bp({ action });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/needs the breakpoint number/);
        expect(ops).toHaveLength(0);
    });

    it("surfaces a refusal, which the API signals by returning False", async () => {
        stub({ controlFails: "CS+ returned False for delete of breakpoint 99" });

        const result = await bp({ action: "delete", number: 99 });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/returned False/);
    });
});
