import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as actionLog from "../../../src/tools/debug/csplus-action-log.js";

/**
 * CS+ fails quietly at both ends of this feature, and both were measured:
 *
 *   - ActionEvent.Set called while the target runs returns None. No exception, no
 *     event, no results ever. Left alone, that answers "does this code run?" with
 *     a confident, wrong "no".
 *   - ActionEvent.Get empties the buffer as it reads. A second call returning
 *     nothing is correct behaviour, not a fault to chase.
 */

const handler = actionLog.createHandler(loadConfig());

function text(result: Awaited<ReturnType<typeof handler>>): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

function stub(options: {
    running?: boolean;
    setReturns?: unknown;
    rows?: unknown[];
    events?: unknown[];
}): {
    ops: string[];
} {
    const ops: string[] = [];
    const daemon: Partial<CsPlusDaemon> = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () =>
            ({
                sendCommand: async (leader: string) =>
                    leader === "IsDebugSessionRunning"
                        ? options.running
                            ? "running"
                            : "break"
                        : "",
                send: async () => "",
            }) as unknown as IsClient,
        runScriptCommand: async (op: string) => {
            ops.push(op);
            const data =
                op === "setActionEvent"
                    ? (options.setReturns ?? { number: 1, raw: "1" })
                    : op === "getActionEvents"
                      ? (options.rows ?? [])
                      : op === "clearActionEvents"
                        ? { removed: 1 }
                        : op === "listActionEvents"
                          ? (options.events ?? [])
                          : [];
            return { seq: 0, ok: true, error: null, execMs: 5, data };
        },
    };
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
    return { ops };
}

describe("csplus_action_log", () => {
    it("refuses to arm while the target runs, where CS+ would just do nothing", async () => {
        const { ops } = stub({ running: true });

        const result = await handler({
            action: "set",
            address: "update_display",
            expression: "display_level",
        });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/must be halted/);
        // Nothing may reach CS+: it would accept the call and record nothing.
        expect(ops).not.toContain("setActionEvent");
    });

    it("checks the list before calling a missing event number a failure", async () => {
        // Measured 2026-08-11: Set returned None with the target halted, and the
        // event was armed anyway -- it appeared in the list and its results came
        // back on the next drain. Treating None as failure reported a working
        // event as broken, which is the opposite of what the check was for.
        // The trigger turned out to be arming a duplicate: the same address and
        // expression twice. CS+ declines to make a second one and says nothing.
        stub({
            running: false,
            setReturns: { number: null, raw: "None" },
            events: [
                {
                    number: 1,
                    name: "Python ActionEvent0001",
                    enabled: true,
                    address: "update_display",
                    output: "",
                    expression: "display_level",
                },
            ],
        });

        const result = await handler({
            action: "set",
            address: "update_display",
            expression: "display_level",
        });

        expect(result.isError).toBeFalsy();
        expect(text(result)).toMatch(/"eventNumber": 1/);
        expect(text(result)).toMatch(/confirmedByList/);
    });

    it("fails only when nothing is listed either", async () => {
        const { ops } = stub({
            running: false,
            setReturns: { number: null, raw: "None" },
            events: [],
        });

        const result = await handler({
            action: "set",
            address: "nowhere",
            expression: "display_level",
        });

        expect(ops).toContain("setActionEvent");
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/none is listed there afterwards/);
    });

    it("arms and reports the event number", async () => {
        stub({ running: false });

        const result = await handler({
            action: "set",
            address: "update_display",
            expression: "display_level,press",
            label: "BL ",
        });

        expect(result.isError).toBeFalsy();
        expect(text(result)).toMatch(/"eventNumber": 1/);
        expect(text(result)).toMatch(/drain/);
    });

    it("reports whether the target is still running, rather than assuming", async () => {
        // Recording does not stop the target -- 12s and 15s runs across three
        // sessions say so. But during one longer session it was twice found
        // halted at the event address, and nothing reproduced it. So the state
        // is read each time instead of being asserted from what is usual.
        stub({ running: false, rows: [] });

        const payload = JSON.parse(text(await handler({ action: "drain" })));

        expect(payload.targetRunning).toBe(false);
        expect(payload.halted).toMatch(/nothing is recorded while it is halted/);
    });

    it("says an empty drain is ambiguous rather than reporting 'never ran'", async () => {
        stub({ running: true, rows: [] });

        const result = await handler({ action: "drain" });
        const payload = JSON.parse(text(result));

        expect(payload.count).toBe(0);
        // The three real explanations, none of which is "the code did not run".
        expect(payload.note).toMatch(/already drained/);
        expect(payload.note).toMatch(/never armed/);
    });

    it("warns that drained results are consumed", async () => {
        stub({
            running: true,
            rows: [{ address: "update_display", expression: "display_level = 0x1" }],
        });

        const result = await handler({ action: "drain" });

        expect(text(result)).toMatch(/consumed/);
        expect(text(result)).toMatch(/display_level = 0x1/);
    });
});
