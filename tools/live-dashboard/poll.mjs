/**
 * One polling cycle, with nothing in it that needs a debug session.
 *
 * Separated so the composition can be tested, because the composition is where
 * both of this dashboard's real faults were. The predicates it uses were each
 * correct on their own; what went wrong was when they ran and against what.
 *
 * `read` is the only thing the caller has to supply: given an entry, produce a
 * number or throw. A live session provides one; a test provides another.
 */
import {
    allRead,
    applyLinear,
    decode,
    readPathIsRunning,
    settingsDue,
} from "./decode.mjs";

/**
 * Read a set of entries into a bucket, recording failures rather than throwing.
 *
 * A failed read is stored as an entry with `failed: true` instead of being
 * dropped, because "we could not read this" and "this is not being watched" look
 * identical once a value is simply missing.
 */
export async function readInto(bucket, entries, { read, enums, onChartValue }) {
    for (const entry of entries) {
        const base = { label: entry.label ?? entry.expr, group: entry.group ?? null };
        try {
            const raw = await read(entry);
            bucket[entry.expr] = { ...base, raw, decoded: decode(entry, enums, raw), failed: false };
            if (entry.chart && onChartValue) onChartValue(entry.expr, raw);
        } catch {
            bucket[entry.expr] = { ...base, raw: null, decoded: null, failed: true };
        }
    }
}

/**
 * Advance the dashboard by one tick.
 *
 * The order matters and is the point of testing it:
 *
 *  1. the live tier, every time
 *  2. the static tier, but only until it has been read *successfully* -- a
 *     transient E1203129 at startup otherwise left calibration blank for the
 *     whole run, indistinguishable on screen from values that were empty
 *  3. the settings tier on its own cadence, because those are operator-editable
 *     and leaving them in the read-once tier meant an edit never appeared
 *  4. the read path, re-decided from what actually came back rather than left
 *     frozen at the startup guess
 *  5. derived values last, since they read the tiers filled in above
 */
export async function pollOnce(state, tiers, deps) {
    const { live, settings, statics } = tiers;
    const began = deps.now();

    await readInto(state.live, live, deps);

    if (!allRead(statics, state.static)) {
        await readInto(state.static, statics, deps);
        if (allRead(statics, state.static)) state.staticReadAtTick = state.tick;
    }

    if (settingsDue(state.tick, state.settingsEveryTicks)) {
        await readInto(state.static, settings, deps);
        state.settingsReadAtTick = state.tick;
    }

    if (readPathIsRunning(state.readPath, live, state.live)) {
        state.readPath = "running";
        state.warning = null;
    }

    for (const entry of live) {
        const derived = applyLinear(entry, state.live, state.static);
        if (derived) state.live[entry.expr].decoded = derived;
    }

    state.targetRunning = await deps.isRunning();
    state.lastPollMs = deps.now() - began;
    state.tick += 1;
    return state;
}
