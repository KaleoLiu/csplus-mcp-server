/**
 * One polling cycle, driven by a fake target.
 *
 * The predicates are tested next door; this is about when they run and against
 * what, which is where both of the dashboard's real faults lived. Neither was a
 * wrong calculation:
 *
 *   - calibration was read once and, when that one read failed transiently,
 *     stayed blank for the entire run
 *   - setpoints were classified as read-once, so editing one on the panel
 *     changed nothing on screen and nothing indicated staleness
 *
 * Both are ordering and tiering, so both need the cycle rather than the pieces.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JS module, deliberately outside the TS build
import { pollOnce } from "../../../tools/live-dashboard/poll.mjs";

interface Entry {
    expr: string;
    chart?: boolean;
    scale?: number;
    unit?: string;
    linear?: Record<string, unknown>;
}

const LIVE: Entry[] = [{ expr: "value", chart: true }];
const SETTINGS: Entry[] = [{ expr: "setpoint" }];
const STATIC: Entry[] = [{ expr: "cal" }];

function freshState(over: Record<string, unknown> = {}) {
    return {
        tick: 0,
        settingsEveryTicks: 5,
        settingsReadAtTick: 0,
        staticReadAtTick: 0,
        readPath: "settling",
        warning: "not ready yet",
        targetRunning: null,
        lastPollMs: null,
        live: {} as Record<string, { raw: number | null; failed: boolean; decoded: string | null }>,
        static: {} as Record<string, { raw: number | null; failed: boolean }>,
        ...over,
    };
}

/** A target whose answers are scripted per expression. */
function target(values: Record<string, number | Error | Array<number | Error>>) {
    const calls: string[] = [];
    const counts: Record<string, number> = {};
    return {
        calls,
        deps: {
            read: async (entry: Entry) => {
                calls.push(entry.expr);
                counts[entry.expr] = (counts[entry.expr] ?? 0) + 1;
                const n = counts[entry.expr];
                const scripted = values[entry.expr];
                const answer = Array.isArray(scripted)
                    ? (scripted[n - 1] ?? scripted[scripted.length - 1])
                    : scripted;
                if (answer instanceof Error) throw answer;
                if (answer === undefined) throw new Error(`nothing scripted for ${entry.expr}`);
                return answer;
            },
            enums: {},
            onChartValue: () => {},
            now: () => 0,
            isRunning: async () => true,
        },
    };
}

const tiers = { live: LIVE, settings: SETTINGS, statics: STATIC };

describe("one polling cycle", () => {
    it("reads live every tick and static only until it succeeds", async () => {
        const t = target({ value: 1, setpoint: 2, cal: 3 });
        const state = freshState();

        await pollOnce(state, tiers, t.deps);
        expect(t.calls).toEqual(["value", "cal"]);

        t.calls.length = 0;
        await pollOnce(state, tiers, t.deps);
        // Static is done, so this tick costs one read rather than two.
        expect(t.calls).toEqual(["value"]);
    });

    it("keeps retrying static until a read actually succeeds", async () => {
        /* The measured failure: E1203129 on the first read after a session opens.
           Read-once would have left calibration blank for the whole run. */
        const t = target({
            value: 1,
            cal: [new Error("E1203129 Real-time RAM monitoring failed."), 1903],
            setpoint: 2,
        });
        const state = freshState();

        await pollOnce(state, tiers, t.deps);
        expect(state.static.cal.failed).toBe(true);
        expect(state.staticReadAtTick).toBe(0);

        await pollOnce(state, tiers, t.deps);
        expect(state.static.cal.raw).toBe(1903);
        expect(state.staticReadAtTick).toBe(1);

        t.calls.length = 0;
        await pollOnce(state, tiers, t.deps);
        expect(t.calls).toEqual(["value"]);
    });

    it("re-reads settings on their cadence, so an edit appears", async () => {
        const t = target({ value: 1, cal: 3, setpoint: [10, 99] });
        const state = freshState({ settingsEveryTicks: 3 });

        await pollOnce(state, tiers, t.deps); // tick 0 -> 1, no settings read
        expect(state.static.setpoint).toBeUndefined();

        await pollOnce(state, tiers, t.deps); // 1 -> 2
        await pollOnce(state, tiers, t.deps); // 2 -> 3, due at tick 3
        await pollOnce(state, tiers, t.deps);

        expect(state.static.setpoint.raw).toBe(10);
        expect(state.settingsReadAtTick).toBe(3);
    });

    it("never re-reads settings when the cadence is off", async () => {
        const t = target({ value: 1, cal: 3, setpoint: 2 });
        const state = freshState({ settingsEveryTicks: 0 });

        for (let i = 0; i < 6; i++) await pollOnce(state, tiers, t.deps);

        expect(t.calls.filter((c) => c === "setpoint")).toEqual([]);
    });

    it("replaces the startup read-path guess once anything comes back", async () => {
        const t = target({ value: 1, cal: 3, setpoint: 2 });
        const state = freshState();

        await pollOnce(state, tiers, t.deps);

        expect(state.readPath).toBe("running");
        expect(state.warning).toBeNull();
    });

    it("leaves the guess alone while everything is still failing", async () => {
        const t = target({
            value: new Error("still refused"),
            cal: new Error("still refused"),
            setpoint: new Error("still refused"),
        });
        const state = freshState();

        await pollOnce(state, tiers, t.deps);

        expect(state.readPath).toBe("settling");
        expect(state.warning).toBe("not ready yet");
        expect(state.live.value.failed).toBe(true);
    });

    it("derives from tiers filled in earlier in the same cycle", async () => {
        /* The order is the substance here: the linear mapping anchors on static
           values, so deriving before reading them would silently produce nothing
           on the first tick. */
        const live: Entry[] = [
            {
                expr: "pwm",
                linear: {
                    lowExpr: "lo",
                    highExpr: "hi",
                    lowValue: 1,
                    highValue: 5,
                    unit: "V",
                    decimals: 2,
                },
            },
        ];
        const statics: Entry[] = [{ expr: "lo" }, { expr: "hi" }];
        const t = target({ pwm: 4571, lo: 1522, hi: 7627 });
        const state = freshState();

        await pollOnce(state, { live, settings: [], statics }, t.deps);

        expect(state.live.pwm.decoded).toBe("3.00 V");
    });

    it("counts the tick and records the target state", async () => {
        const t = target({ value: 1, cal: 3, setpoint: 2 });
        const state = freshState();

        await pollOnce(state, tiers, t.deps);

        expect(state.tick).toBe(1);
        expect(state.targetRunning).toBe(true);
        expect(state.lastPollMs).toBe(0);
    });
});
