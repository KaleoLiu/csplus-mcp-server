/**
 * The live dashboard's decoding, tested without a debug session.
 *
 * This is the layer that decides what a person reads off the page, and every
 * failure in it is quiet: a mislabelled enum looks exactly like a correct one,
 * and a stale value looks exactly like a value that has not changed. Both
 * happened before these existed -- setpoints sat in the tier that is read once,
 * so editing one on the panel changed nothing on screen and nothing said so.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JS module, deliberately not part of the TS build
import {
    allRead,
    applyLinear,
    checkWrite,
    decode,
    readPathIsRunning,
    route,
    settingsDue,
    watchEntries,
    writableEntries,
    writeRefusedWhileRunning,
} from "../../../tools/live-dashboard/decode.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const ENUMS = {
    mode: { "0": "EASY", "1": "HYS", "3": "OFF" },
};

describe("decode", () => {
    it("names an enum value", () => {
        expect(decode({ enum: "mode" }, ENUMS, 3)).toBe("OFF");
    });

    it("says an enum value is unknown instead of showing a bare number", () => {
        /* Passing 7 through would read as a value that has no label, rather than
           as a table missing an entry. */
        expect(decode({ enum: "mode" }, ENUMS, 7)).toBe("(mode 7?)");
    });

    it("scales to engineering units", () => {
        expect(decode({ scale: 0.1, unit: "kPa" }, ENUMS, 550)).toBe("55.0 kPa");
        expect(decode({ scale: 0.001, unit: "V", decimals: 3 }, ENUMS, 3300)).toBe("3.300 V");
    });

    it("keeps the sign, so a vacuum reading is not shown as pressure", () => {
        expect(decode({ scale: 0.1, unit: "kPa" }, ENUMS, -900)).toBe("-90.0 kPa");
    });

    it("returns null rather than inventing a value when the read failed", () => {
        expect(decode({ enum: "mode" }, ENUMS, null)).toBeNull();
        expect(decode({ scale: 0.1 }, ENUMS, undefined)).toBeNull();
    });

    it("falls back to a fixed note, and to nothing at all", () => {
        expect(decode({ note: "ADC at 0 kPa" }, ENUMS, 1903)).toBe("ADC at 0 kPa");
        expect(decode({}, ENUMS, 42)).toBeNull();
    });
});

describe("applyLinear", () => {
    const entry = {
        expr: "pwm",
        linear: {
            lowExpr: "lo",
            highExpr: "hi",
            lowValue: 1,
            highValue: 5,
            unit: "V",
            decimals: 2,
        },
    };

    it("maps counts onto the anchored range", () => {
        const live = { pwm: { raw: 4571 } };
        const statics = { lo: { raw: 1522 }, hi: { raw: 7627 } };
        /* Midpoint of a 1-5 V span, which is where 0 kPa sits on a compound
           sensor -- the reading that confirmed the whole output chain. */
        expect(applyLinear(entry, live, statics)).toBe("3.00 V");
    });

    it("hits the anchors exactly", () => {
        const statics = { lo: { raw: 1522 }, hi: { raw: 7627 } };
        expect(applyLinear(entry, { pwm: { raw: 1522 } }, statics)).toBe("1.00 V");
        expect(applyLinear(entry, { pwm: { raw: 7627 } }, statics)).toBe("5.00 V");
    });

    it("gives up rather than dividing by equal anchors", () => {
        /* An uncalibrated unit really does have both at zero, and then the analog output was dead rather than merely wrong. */
        const statics = { lo: { raw: 0 }, hi: { raw: 0 } };
        expect(applyLinear(entry, { pwm: { raw: 100 } }, statics)).toBeNull();
    });

    it("gives up when an anchor has not been read", () => {
        expect(
            applyLinear(entry, { pwm: { raw: 100 } }, { lo: { raw: null }, hi: { raw: 5 } }),
        ).toBeNull();
        expect(
            applyLinear(entry, { pwm: { raw: null } }, { lo: { raw: 1 }, hi: { raw: 5 } }),
        ).toBeNull();
    });

    it("is inert for an entry that declares no mapping", () => {
        expect(applyLinear({ expr: "x" }, { x: { raw: 1 } }, {})).toBeNull();
    });
});

describe("watchEntries", () => {
    it("keeps expressions and drops the comment objects", () => {
        const entries = watchEntries([
            { _note: "why these are here" },
            { expr: "a" },
            { expr: "b" },
        ]);
        expect(entries.map((e: { expr: string }) => e.expr)).toEqual(["a", "b"]);
    });

    it("treats an absent list as empty", () => {
        expect(watchEntries(undefined)).toEqual([]);
    });
});

describe("settingsDue", () => {
    it("does not re-read on the tick that startup already covered", () => {
        expect(settingsDue(0, 5)).toBe(false);
    });

    it("comes round on the declared interval", () => {
        expect(settingsDue(5, 5)).toBe(true);
        expect(settingsDue(10, 5)).toBe(true);
        expect(settingsDue(4, 5)).toBe(false);
    });

    it("can be switched off", () => {
        expect(settingsDue(100, 0)).toBe(false);
    });
});

describe("the bundled example watch file", () => {
    const example = JSON.parse(
        readFileSync(join(REPO, "tools", "live-dashboard", "watch.example.json"), "utf8"),
    );

    it("declares all three tiers, since the tiering is the part that misleads", () => {
        expect(watchEntries(example.live).length).toBeGreaterThan(0);
        expect(watchEntries(example.settings).length).toBeGreaterThan(0);
        expect(watchEntries(example.static).length).toBeGreaterThan(0);
    });

    it("decodes every entry it declares", () => {
        const all = [
            ...watchEntries(example.live),
            ...watchEntries(example.settings),
            ...watchEntries(example.static),
        ];
        for (const entry of all as Array<{ expr: string; enum?: string }>) {
            if (!entry.enum) continue;
            expect(example.enums, `${entry.expr} names enum "${entry.enum}"`).toHaveProperty(
                entry.enum,
            );
        }
    });

    it("anchors every linear mapping on expressions it actually reads", () => {
        const known = new Set(
            [
                ...watchEntries(example.live),
                ...watchEntries(example.settings),
                ...watchEntries(example.static),
            ].map((e: { expr: string }) => e.expr),
        );
        for (const entry of watchEntries(example.live) as Array<{
            expr: string;
            linear?: { lowExpr: string; highExpr: string };
        }>) {
            if (!entry.linear) continue;
            expect(known, `${entry.expr} anchors on ${entry.linear.lowExpr}`).toContain(
                entry.linear.lowExpr,
            );
            expect(known, `${entry.expr} anchors on ${entry.linear.highExpr}`).toContain(
                entry.linear.highExpr,
            );
        }
    });
});

describe("allRead", () => {
    const entries = [{ expr: "a" }, { expr: "b" }];

    it("is false until every entry has come back", () => {
        expect(allRead(entries, { a: { failed: false } })).toBe(false);
        expect(allRead(entries, { a: { failed: false }, b: { failed: true } })).toBe(false);
    });

    it("is true once they all have", () => {
        expect(allRead(entries, { a: { failed: false }, b: { failed: false } })).toBe(true);
    });

    /**
     * This is what "read once" has to mean. A transient E1203129 at startup --
     * the RAM monitor briefly refusing just after a session opens -- otherwise
     * left the calibration tier blank for the whole run, indistinguishable on
     * screen from values that were genuinely empty.
     */
    it("treats a failed first read as not yet read, so the retry happens", () => {
        expect(allRead(entries, { a: { failed: true }, b: { failed: true } })).toBe(false);
    });
});

describe("readPathIsRunning", () => {
    const entries = [{ expr: "a" }, { expr: "b" }];

    it("promotes a startup guess once anything reads", () => {
        expect(readPathIsRunning("settling", entries, { a: { failed: false } })).toBe(true);
    });

    /**
     * A halted target answers every read, so a successful read cannot tell the
     * two apart -- and promoting on one would put the label back to claiming the
     * property the probe had just failed to establish.
     *
     * Measured on the Simulator 2026-08-17: reads came back, the label said
     * "running", and the target was halted the whole time.
     */
    it("does not promote a halted target just because reads succeed", () => {
        expect(readPathIsRunning("read while halted", entries, { a: { failed: false } })).toBe(
            false,
        );
    });

    it("stays put while everything is still failing", () => {
        expect(readPathIsRunning("refused", entries, { a: { failed: true } })).toBe(false);
    });

    it("does not churn once it already says running", () => {
        expect(readPathIsRunning("running", entries, { a: { failed: false } })).toBe(false);
    });
});

describe("route", () => {
    /**
     * /api/shutdown is the only reliable way to stop a server holding a debug
     * session: a process started from a background shell has no console, so
     * Ctrl-C never arrives, and killing it skips the clean session close -- which
     * on an E2 Lite costs a physical USB replug.
     */
    it("resolves the endpoints, including the one that matters most", () => {
        expect(route("/api/shutdown")).toBe("shutdown");
        expect(route("/api/state")).toBe("state");
        expect(route("/api/refresh")).toBe("refresh");
        expect(route("/")).toBe("page");
        expect(route("/index.html")).toBe("page");
    });

    it("does not shut down on a near miss", () => {
        expect(route("/api/shutdow")).toBe("notFound");
        expect(route("/api/shutdown/")).toBe("notFound");
        expect(route("/shutdown")).toBe("notFound");
        expect(route(undefined)).toBe("notFound");
    });

    it("resolves the write endpoint", () => {
        expect(route("/api/set")).toBe("set");
        expect(route("/api/set/")).toBe("notFound");
    });

    /**
     * A query string must not hide the route.
     *
     * Measured on the Simulator: `GET /api/set?expr=x&value=1` -- the form the
     * write endpoint was first proposed in, and the one someone tries first --
     * matched nothing and returned 404, so the caller was told the endpoint does
     * not exist rather than that it needs POST, and the 405 branch was dead code
     * for precisely that request.
     */
    it("ignores a query string when resolving", () => {
        expect(route("/api/set?expr=g_mode&value=1")).toBe("set");
        expect(route("/api/state?t=1")).toBe("state");
        expect(route("/?x=1")).toBe("page");
    });
});

/**
 * The dashboard was read-only by design, and this is the layer that decides
 * whether a write ever reaches the target.
 *
 * Every rejection tested here is one that never touches the target, which is the
 * only protection worth having: the permitted set comes from the watch file, so
 * a value that must not be written is protected by being absent from a list --
 * not by whoever calls the endpoint remembering to avoid it.
 */
describe("write permission", () => {
    const writable = writableEntries([
        { expr: "mode", type: "int", min: 0, max: 3 },
        { expr: "gain", type: "float", min: 0, max: 10 },
        { expr: "plain" },
        { label: "a comment, no expr" },
    ]);

    it("keeps only real entries, the way watchEntries does", () => {
        expect(writable.map((w) => w.expr)).toEqual(["mode", "gain", "plain"]);
    });

    it("is closed by default -- an empty list writes nothing", () => {
        const shut = checkWrite(writableEntries(undefined), "mode", 1);
        expect(shut.ok).toBe(false);
        expect(shut.status).toBe(403);
    });

    it("refuses an expression nobody declared", () => {
        const r = checkWrite(writable, "something_else", 1);
        expect(r.ok).toBe(false);
        expect(r.status).toBe(403);
        /* Naming the permitted set turns a typo into something answerable. */
        expect(r.error).toContain("mode");
    });

    it("refuses a near miss rather than guessing", () => {
        expect(checkWrite(writable, "mod", 1).ok).toBe(false);
        expect(checkWrite(writable, "Mode", 1).ok).toBe(false);
        expect(checkWrite(writable, "", 1).ok).toBe(false);
        expect(checkWrite(writable, undefined, 1).ok).toBe(false);
    });

    it("enforces the declared range before anything reaches the target", () => {
        expect(checkWrite(writable, "mode", 0).ok).toBe(true);
        expect(checkWrite(writable, "mode", 3).ok).toBe(true);
        expect(checkWrite(writable, "mode", 4).ok).toBe(false);
        expect(checkWrite(writable, "mode", -1).ok).toBe(false);
    });

    it("will not write a fraction into an integer", () => {
        expect(checkWrite(writable, "mode", 1.5).ok).toBe(false);
        expect(checkWrite(writable, "gain", 1.5).ok).toBe(true);
    });

    it("rejects values that are not numbers at all", () => {
        for (const bad of [undefined, null, "abc", {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(checkWrite(writable, "mode", bad).ok, `${JSON.stringify(bad)}`).toBe(false);
        }
    });

    it("accepts a numeric string, because a form field sends one", () => {
        const r = checkWrite(writable, "mode", "2");
        expect(r.ok).toBe(true);
        expect(r.value).toBe(2);
    });

    it("leaves an entry with no bounds unbounded", () => {
        expect(checkWrite(writable, "plain", -9999).ok).toBe(true);
    });
});

/**
 * A write refused because the target is running is not a broken write, and the
 * two need opposite responses: this one gets reported, never worked around by
 * halting the target -- which would destroy the property the dashboard exists
 * for, and whose resume is a reset rather than a continue.
 */
describe("writeRefusedWhileRunning", () => {
    it("recognises the two codes that mean 'not while it runs'", () => {
        expect(writeRefusedWhileRunning(new Error("E1212294 ..."))).toBe(true);
        expect(writeRefusedWhileRunning("E1203129 Real-time RAM monitoring failed")).toBe(true);
    });

    it("does not swallow an ordinary failure", () => {
        expect(writeRefusedWhileRunning(new Error("no such symbol"))).toBe(false);
        expect(writeRefusedWhileRunning(undefined)).toBe(false);
    });
});
