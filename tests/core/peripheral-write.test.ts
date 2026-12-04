import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
    clearModuleFunctionUsage,
    indexPeripheralFlags,
    indexSettings,
    PeripheralWriteError,
    setSettings,
    settingPath,
} from "../../src/core/peripheral-write.js";

const FIXTURE = join(
    import.meta.dirname,
    "..",
    "..",
    "fixtures",
    "sample-project",
    "RL78_G13_Tutorial_Basic_Operation_CC.mtpj",
);

/** Read-only: nothing here ever writes back to the fixture. */
const PROJECT = readFileSync(FIXTURE, "utf-8");

/**
 * A payload in the same half-escaped shape CS+ writes: tags escaped, attribute
 * quotes not. Small enough to reason about, real enough to exercise the walker.
 */
const SYNTHETIC = [
    "<Prop>&lt;RL78G13&gt;",
    "  &lt;VAR&gt;",
    '    &lt;setting name="ignored" value="var" /&gt;',
    "  &lt;/VAR&gt;",
    "  &lt;DIR&gt;",
    '    &lt;setting name="ignored" value="dir" /&gt;',
    "  &lt;/DIR&gt;",
    "  &lt;MACRO&gt;",
    '    &lt;WDT SetFlag="False" HelpID="wdt"&gt;',
    '      &lt;WDT SetFlag="True" MacroName="WDT" /&gt;',
    "    &lt;/WDT&gt;",
    '    &lt;PORT SetFlag="True"&gt;',
    '      &lt;PORT SetFlag="True" MacroName="PORT" /&gt;',
    "    &lt;/PORT&gt;",
    "  &lt;/MACRO&gt;",
    "  &lt;SETTING&gt;",
    "    &lt;WDT&gt;",
    '      &lt;setting name="Operation" value="unused" /&gt;',
    "    &lt;/WDT&gt;",
    "    &lt;PORT&gt;",
    "      &lt;PortP6&gt;",
    "        &lt;P63&gt;",
    '          &lt;setting name="Output_value" value="0" /&gt;',
    "        &lt;/P63&gt;",
    "      &lt;/PortP6&gt;",
    "    &lt;/PORT&gt;",
    "  &lt;/SETTING&gt;",
    "&lt;/RL78G13&gt;</Prop>",
].join("\r\n");

describe("indexSettings", () => {
    it("finds every setting in the real project", () => {
        // 375 is what CS+ wrote; a change here means the walker started skipping
        // or double-counting, which no other assertion would catch.
        expect(indexSettings(PROJECT)).toHaveLength(375);
    });

    it("addresses a nested pin by its element path", () => {
        const found = indexSettings(PROJECT).filter(
            (s) => settingPath(s) === "PORT.PortP6.P63.Output_value",
        );
        expect(found).toHaveLength(1);
        expect(found[0].value).toBe("0");
    });

    it("indexes only the SETTING block, not VAR or DIR", () => {
        const values = indexSettings(SYNTHETIC).map((s) => s.value);
        expect(values).not.toContain("var");
        expect(values).not.toContain("dir");
        expect(indexSettings(SYNTHETIC).map(settingPath)).toEqual([
            "WDT.Operation",
            "PORT.PortP6.P63.Output_value",
        ]);
    });

    it("points at the value's own bytes, not the whole element", () => {
        const s = indexSettings(SYNTHETIC).find((x) => settingPath(x) === "WDT.Operation");
        if (!s) throw new Error("setting not indexed");
        expect(SYNTHETIC.slice(s.valueStart, s.valueEnd)).toBe("unused");
    });

    it("refuses a project with no Code Generator payload", () => {
        expect(() => indexSettings("<Project/>")).toThrow(PeripheralWriteError);
    });
});

describe("setSettings", () => {
    it("changes only the bytes of the value it was asked to change", () => {
        const result = setSettings(PROJECT, { "PORT.PortP6.P63.Output_value": "1" });
        expect(result.changes).toEqual([
            { path: "PORT.PortP6.P63.Output_value", from: "0", to: "1" },
        ]);

        let differing = 0;
        for (let i = 0; i < Math.max(PROJECT.length, result.text.length); i++) {
            if (PROJECT[i] !== result.text[i]) differing++;
        }
        expect(differing).toBe(1);
    });

    it("is idempotent: setting the current value writes nothing", () => {
        const result = setSettings(PROJECT, { "PORT.PortP6.P63.Output_value": "0" });
        expect(result.changes).toEqual([]);
        expect(result.unchanged).toHaveLength(1);
        expect(result.text).toBe(PROJECT);
    });

    it("applies several edits without one shifting another's offsets", () => {
        const result = setSettings(PROJECT, {
            "PORT.PortP0.P00.Operation": "output",
            "PORT.PortP6.P63.Output_value": "1",
            "CGC.VDD": "VDD3",
        });
        expect(result.changes).toHaveLength(3);

        const after = new Map(indexSettings(result.text).map((s) => [settingPath(s), s.value]));
        expect(after.get("PORT.PortP0.P00.Operation")).toBe("output");
        expect(after.get("PORT.PortP6.P63.Output_value")).toBe("1");
        expect(after.get("CGC.VDD")).toBe("VDD3");
        // Everything else is still exactly where it was.
        expect(indexSettings(result.text)).toHaveLength(375);
    });

    it("handles a longer replacement value, which moves later offsets", () => {
        const result = setSettings(PROJECT, {
            "PORT.PortP0.P00.Operation": "output",
            "PORT.PortP7.P77.Operation": "output",
        });
        const after = new Map(indexSettings(result.text).map((s) => [settingPath(s), s.value]));
        expect(after.get("PORT.PortP0.P00.Operation")).toBe("output");
        expect(after.get("PORT.PortP7.P77.Operation")).toBe("output");
    });

    it("rejects an unknown path and suggests near misses", () => {
        expect(() => setSettings(PROJECT, { "PORT.PortP6.P99.Output_value": "1" })).toThrow(
            /No setting at .*same name/s,
        );
    });

    it("rejects a value that would need escaping", () => {
        expect(() => setSettings(PROJECT, { "PORT.PortP6.P63.Output_value": "a<b" })).toThrow(
            /escaped twice/,
        );
        expect(() => setSettings(PROJECT, { "PORT.PortP6.P63.Output_value": 'a"b' })).toThrow(
            /escaped twice/,
        );
    });

    it("rejects a path that matches more than one setting", () => {
        // Serial declares Channel0 under both SAU0 and SAU1, so such a path names
        // two different registers. Picking one silently would be a real hazard.
        const ambiguous = [
            "&lt;X&gt;&lt;VAR&gt;&lt;/VAR&gt;&lt;SETTING&gt;",
            '&lt;S&gt;&lt;C&gt;&lt;setting name="n" value="a" /&gt;&lt;/C&gt;',
            '&lt;C&gt;&lt;setting name="n" value="b" /&gt;&lt;/C&gt;&lt;/S&gt;',
            "&lt;/SETTING&gt;&lt;/X&gt;",
        ].join("");
        expect(indexSettings(ambiguous).map(settingPath)).toEqual(["S.C.n", "S.C.n"]);
        expect(() => setSettings(ambiguous, { "S.C.n": "z" })).toThrow(/matches 2 settings/);
    });
});

describe("indexPeripheralFlags", () => {
    it("reads the SetFlag of every peripheral the device declares", () => {
        const flags = indexPeripheralFlags(PROJECT);
        expect(flags.map((f) => f.name)).toEqual([
            "CGC",
            "PORT",
            "INTC",
            "Serial",
            "ADC",
            "TAU",
            "WDT",
            "RTC",
            "IT",
            "PCLBUZ",
            "DMAC",
            "LVD",
        ]);
        expect(flags.find((f) => f.name === "CGC")?.setFlag).toBe("True");
        // Visited then switched off -- distinct from never touched, which is "".
        expect(flags.find((f) => f.name === "WDT")?.setFlag).toBe("False");
        expect(flags.find((f) => f.name === "ADC")?.setFlag).toBe("");
    });

    it("does not mistake a peripheral's children for peripherals", () => {
        // The inner <WDT SetFlag="True" MacroName="WDT"/> must not shadow its
        // parent's SetFlag="False", or a disabled peripheral reads as enabled.
        const flags = indexPeripheralFlags(SYNTHETIC);
        expect(flags.map((f) => `${f.name}=${f.setFlag}`)).toEqual(["WDT=False", "PORT=True"]);
    });

    it("points at the flag's own bytes", () => {
        const wdt = indexPeripheralFlags(SYNTHETIC).find((f) => f.name === "WDT");
        if (!wdt) throw new Error("WDT not indexed");
        expect(SYNTHETIC.slice(wdt.valueStart, wdt.valueEnd)).toBe("False");
    });
});

describe("clearModuleFunctionUsage", () => {
    it("turns off the func-node flags for one module only", () => {
        const result = clearModuleFunctionUsage(PROJECT, "PORT");
        expect(result.cleared).toBeGreaterThan(0);
        expect(result.text).not.toBe(PROJECT);
        // Same length: only attribute values change, never the structure.
        expect(result.text.length).toBe(PROJECT.length);
    });

    it("leaves other modules alone", () => {
        const wdtBefore = /&lt;R_WDT_Create[^&]*InUse="([^"]*)"/.exec(PROJECT)?.[1];
        const after = clearModuleFunctionUsage(PROJECT, "PORT").text;
        const wdtAfter = /&lt;R_WDT_Create[^&]*InUse="([^"]*)"/.exec(after)?.[1];
        expect(wdtAfter).toBe(wdtBefore);
    });

    it("clears both InUse and Init, since Init is what puts a call in systeminit", () => {
        const after = clearModuleFunctionUsage(PROJECT, "PORT").text;
        const entry = /&lt;R_PORT_Create[^&]*/.exec(after)?.[0] ?? "";
        expect(entry).toContain('InUse="0"');
        if (entry.includes("Init=")) expect(entry).toContain('Init="0"');
    });

    it("does not touch the MACRO declaration that shares the module's name", () => {
        // <PORT SetFlag="True"> in MACRO has the same tag as the func node's
        // <PORT>; only the latter lists files, so only it may be rewritten.
        const after = clearModuleFunctionUsage(PROJECT, "PORT").text;
        const flagBefore = /&lt;PORT[^&]*SetFlag="([^"]*)"/.exec(PROJECT)?.[1];
        const flagAfter = /&lt;PORT[^&]*SetFlag="([^"]*)"/.exec(after)?.[1];
        expect(flagAfter).toBe(flagBefore);
    });

    it("is a no-op for a module with no func node", () => {
        expect(clearModuleFunctionUsage(PROJECT, "NoSuchPeripheral").cleared).toBe(0);
    });
});
