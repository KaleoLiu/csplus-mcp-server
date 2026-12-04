/**
 * Turning a raw number into something a person can read.
 *
 * Separate from the server so it can be tested without a debug session: this is
 * where a watch file's declarations become the text on the page, and getting it
 * wrong is silent -- a mislabelled enum reads exactly like a correct one.
 *
 * A watch file declares, it does not compute. Three forms cover what a firmware
 * value actually is, and none of them lets the file run code:
 *
 *   enum   look the raw value up in a table
 *   scale  multiply and append a unit
 *   note   a fixed caption, for values whose meaning is positional
 */

/**
 * @param {{enum?: string, scale?: number, decimals?: number, unit?: string, note?: string}} entry
 * @param {Record<string, Record<string, string>>} enums
 * @param {number|null|undefined} raw
 * @returns {string|null}
 */
export function decode(entry, enums, raw) {
    if (raw === null || raw === undefined) return null;
    if (entry.enum) {
        const table = enums[entry.enum] ?? {};
        /* An unknown value is reported as unknown rather than passed through as
           a bare number: silently showing "7" where every other row shows a name
           reads as a value that simply has no label, not as a gap in the table. */
        return table[String(raw)] ?? `(${entry.enum} ${raw}?)`;
    }
    if (typeof entry.scale === "number") {
        const value = raw * entry.scale;
        return `${value.toFixed(entry.decimals ?? 1)}${entry.unit ? ` ${entry.unit}` : ""}`;
    }
    if (entry.note) return entry.note;
    return null;
}

/**
 * A two-point linear map from raw counts to engineering units, anchored on two
 * values that are themselves being read. Declared rather than hard-coded,
 * because which pair anchors the scale is firmware-specific.
 *
 * @param {{expr: string, linear?: object}} entry
 * @param {Record<string, {raw: number|null}>} live
 * @param {Record<string, {raw: number|null}>} statics
 * @returns {string|null}
 */
export function applyLinear(entry, live, statics) {
    const spec = entry.linear;
    if (!spec) return null;
    const lo = statics[spec.lowExpr]?.raw;
    const hi = statics[spec.highExpr]?.raw;
    const raw = live[entry.expr]?.raw;
    /* Equal anchors would divide by zero; an uncalibrated unit really can have
       both, so this is a state to report as unknown rather than an impossibility. */
    if (lo == null || hi == null || raw == null || hi === lo) return null;
    const value = spec.lowValue + ((raw - lo) * (spec.highValue - spec.lowValue)) / (hi - lo);
    return `${value.toFixed(spec.decimals ?? 2)}${spec.unit ? ` ${spec.unit}` : ""}`;
}

/**
 * Entries without an `expr` are comments -- JSON has no other way to carry one
 * inside an array, and a watch file benefits from explaining itself.
 *
 * @param {Array<object>|undefined} entries
 */
export function watchEntries(entries) {
    return (entries ?? []).filter((entry) => entry?.expr);
}

/**
 * Whether the settings tier is due on this tick.
 *
 * Tick 0 is excluded because startup has just read everything; re-reading it
 * immediately would only cost time. 0 disables the refresh entirely.
 *
 * @param {number} tick
 * @param {number} every
 */
export function settingsDue(tick, every) {
    return every > 0 && tick > 0 && tick % every === 0;
}

/**
 * Has every one of these entries been read successfully at least once?
 *
 * "Read once" has to mean "read once *successfully*". A transient failure at
 * startup -- measured as E1203129, the RAM monitor briefly refusing just after a
 * session opens -- otherwise left the calibration tier null for the entire run,
 * displayed as blanks with nothing to distinguish "never obtained" from "empty".
 *
 * @param {Array<{expr: string}>} entries
 * @param {Record<string, {failed: boolean}>} bucket
 */
export function allRead(entries, bucket) {
    return entries.every((entry) => bucket[entry.expr]?.failed === false);
}

/**
 * Should the startup read-path guess be replaced by what is actually happening?
 *
 * The probe runs once, before the target has settled, so a transient refusal
 * used to freeze the answer at "error" for the whole run even as every
 * subsequent read succeeded. One expression coming back is enough to know.
 *
 * @param {string|null} current
 * @param {Array<{expr: string}>} entries
 * @param {Record<string, {failed: boolean}>} live
 */
export function readPathIsRunning(current, entries, live) {
    if (current === "running") return false;
    /*
     * "read while halted" already means reads succeed and the target is not
     * executing, so another successful read is not new information -- promoting
     * on it would erase the distinction the probe just made and put the label
     * back to claiming the one property it could not establish.
     *
     * The states this promotion exists for are the transient ones, chiefly the
     * E1203129 that clears itself once reads start coming back.
     */
    if (current === "read while halted") return false;
    return entries.some((entry) => live[entry.expr]?.failed === false);
}

/**
 * Route a dashboard request.
 *
 * Pulled out so the endpoints can be tested without a debug session, and one of
 * them is why: /api/shutdown is the only reliable way to stop a server that
 * holds a session. A process started from a background shell has no console, so
 * Ctrl-C never reaches it, and killing it skips the clean session close -- which
 * on an E2 Lite means a physical USB replug. A typo in this routing would be
 * discovered at exactly the wrong moment.
 *
 * @param {string|undefined} url
 * @returns {"state"|"shutdown"|"refresh"|"page"|"notFound"}
 */
export function route(url) {
    /*
     * Match the path, not the raw URL. Without this, `/api/set?expr=x&value=1`
     * misses every case and lands in notFound -- so the natural first attempt at
     * the write endpoint (a GET with parameters, which is how it was first
     * proposed) answers "no such endpoint" instead of "use POST", and the 405
     * branch is unreachable for exactly the request that needs it.
     *
     * Measured on the Simulator 2026-08-17: GET /api/set?expr=... returned 404.
     */
    const path = typeof url === "string" ? url.split("?")[0] : url;
    switch (path) {
        case "/api/state":
            return "state";
        case "/api/shutdown":
            return "shutdown";
        case "/api/refresh":
            return "refresh";
        case "/api/set":
            return "set";
        case "/":
        case "/index.html":
            return "page";
        default:
            return "notFound";
    }
}

/**
 * The expressions a watch file permits writing, and nothing else.
 *
 * The dashboard was read-only by design, and a write endpoint is the one change
 * that can make it disturb the thing it is watching. So the permission does not
 * live here: the server knows only that a `writable` list exists, and which
 * expressions are on it comes from the watch file, which lives beside the
 * firmware it describes (CLAUDE.md 1.2e).
 *
 * That placement is also the safety property. A board usually has values that
 * must not be touched at all, and the way to protect one is that it is **not on
 * the list** -- not that whoever calls the endpoint remembers to avoid it. An
 * endpoint taking a free-text expression has no such boundary: it can write
 * anything the target has.
 *
 * @param {Array<{expr?: string, type?: string, min?: number, max?: number, label?: string}>|undefined} entries
 */
export function writableEntries(entries) {
    return (entries ?? []).filter((entry) => entry?.expr);
}

/**
 * Decide whether one write is allowed, without performing it.
 *
 * Pure so it can be tested without a target: every rejection here is a write
 * that never reaches the board, which is the only kind of protection worth
 * having when the board is live.
 *
 * @param {ReturnType<typeof writableEntries>} writable
 * @param {unknown} expr
 * @param {unknown} value
 * @returns {{ok: true, entry: object, value: number} | {ok: false, status: number, error: string}}
 */
export function checkWrite(writable, expr, value) {
    if (typeof expr !== "string" || !expr) {
        return { ok: false, status: 400, error: "expr must be a non-empty string" };
    }

    const entry = writable.find((w) => w.expr === expr);
    if (!entry) {
        /* Naming the permitted set is safe -- it is the caller's own watch file --
           and it turns the common mistake (a typo, or an expression nobody
           declared) into something answerable instead of a bare refusal. */
        return {
            ok: false,
            status: 403,
            error:
                `"${expr}" is not writable. The watch file's "writable" list is the only ` +
                `thing this endpoint will write: ${
                    writable.length ? writable.map((w) => w.expr).join(", ") : "(empty)"
                }`,
        };
    }

    /* Not `Number(value)`: it turns null, [] and "" into 0, all of which would
       then pass every check below and write a real 0 to the target. A form field
       sends a string, so those are converted -- nothing else is. */
    const n =
        typeof value === "number"
            ? value
            : typeof value === "string" && value.trim() !== ""
              ? Number(value)
              : Number.NaN;
    if (!Number.isFinite(n)) {
        return { ok: false, status: 400, error: `value must be a finite number, got ${JSON.stringify(value)}` };
    }

    const isFloat = entry.type === "float";
    if (!isFloat && !Number.isInteger(n)) {
        return { ok: false, status: 400, error: `"${expr}" is an integer, got ${n}` };
    }
    if (entry.min != null && n < entry.min) {
        return { ok: false, status: 400, error: `"${expr}" must be >= ${entry.min}, got ${n}` };
    }
    if (entry.max != null && n > entry.max) {
        return { ok: false, status: 400, error: `"${expr}" must be <= ${entry.max}, got ${n}` };
    }

    return { ok: true, entry, value: n };
}

/**
 * Did a write fail because the target is running, rather than because the write
 * was wrong?
 *
 * Worth separating, because the two call for opposite responses. A refusal
 * during execution is the emulator protecting the very property this dashboard
 * exists for -- it must be reported, never worked around by halting the target
 * behind the operator's back.
 *
 * @param {unknown} err
 */
export function writeRefusedWhileRunning(err) {
    const text = String(err);
    return text.includes("E1212294") || text.includes("E1203129");
}
