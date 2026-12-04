import { describe, expect, it } from "vitest";
import { buildScript } from "../../src/core/script-runner.js";
import {
    CODEGEN_BODY,
    crossCheckGate,
    type EngineFacts,
    evaluateGate,
    GENERATED_FILE_PATTERN,
    readExpectedDevice,
} from "../../src/scripts/codegen-script.js";

/** What the engine reports when the bootstrap worked, measured on the RL78/G13 fixture. */
const HEALTHY: EngineFacts = {
    projectBound: true,
    mcuName: "r5f100le",
    chipName: "R5F100LE",
    deviceFamily: "RL78G13",
    compiler: "CCRL",
    moduleCount: 12,
    modules: ["ADC", "CGC", "PORT", "TAU", "WDT"],
    adapters: ["CPAdapterCCRL", "CPAdapter78K0R"],
};

/**
 * What the engine reports in console mode without the bootstrap: every object
 * exists, nothing is loaded. This is the state that must never reach Generate().
 */
const UNPOPULATED: EngineFacts = {
    projectBound: false,
    mcuName: null,
    chipName: null,
    deviceFamily: "None",
    compiler: "CC78K0R",
    moduleCount: 0,
    modules: [],
    adapters: [],
};

const EXPECTED = { mcu: "R5F100LE", family: "RL78G13" };

describe("readExpectedDevice", () => {
    it("reads the chip the project declares", () => {
        const xml = "<X><DeviceName>R5F100LE</DeviceName></X>";
        expect(readExpectedDevice(xml, "RL78G13")).toEqual({
            mcu: "R5F100LE",
            family: "RL78G13",
        });
    });

    it("accepts the tag repeating, which every real project does", () => {
        // Once per build tool and once per debug tool, all naming the same chip.
        const xml = "<DeviceName>R5F100LE</DeviceName>x<DeviceName>R5F100LE</DeviceName>";
        expect(readExpectedDevice(xml, "RL78G13").mcu).toBe("R5F100LE");
    });

    it("refuses a project that names two different devices", () => {
        const xml = "<DeviceName>R5F100LE</DeviceName><DeviceName>R5F1XXXX</DeviceName>";
        expect(() => readExpectedDevice(xml, "RL78G13")).toThrow(/more than one device/);
    });

    it("refuses a project with no device at all", () => {
        expect(() => readExpectedDevice("<X/>", "RL78G13")).toThrow(/no <DeviceName>/);
    });
});

describe("evaluateGate", () => {
    it("passes when the engine independently names the project's chip", () => {
        const verdict = evaluateGate(EXPECTED, HEALTHY);
        expect(verdict.passed).toBe(true);
        expect(verdict.checks.every((c) => c.ok)).toBe(true);
    });

    it("ignores case, because the engine lower-cases the MCU name", () => {
        // The engine says "r5f100le"; the project file says "R5F100LE".
        expect(
            evaluateGate(EXPECTED, HEALTHY).checks.find((c) => c.name === "mcuMatches")?.ok,
        ).toBe(true);
    });

    it("fails every device check when the bootstrap never ran", () => {
        const verdict = evaluateGate(EXPECTED, UNPOPULATED);
        expect(verdict.passed).toBe(false);
        const failed = verdict.checks.filter((c) => !c.ok).map((c) => c.name);
        expect(failed).toEqual(["projectBound", "mcuMatches", "familyMatches", "modulesLoaded"]);
    });

    it("fails when the engine loaded a different chip from the same family", () => {
        // The dangerous case: everything looks alive, the registers are wrong.
        const verdict = evaluateGate(EXPECTED, { ...HEALTHY, mcuName: "r5f100gc" });
        expect(verdict.passed).toBe(false);
        expect(verdict.checks.find((c) => c.name === "mcuMatches")?.actual).toBe("r5f100gc");
    });

    it("fails when the device library loaded no peripheral modules", () => {
        expect(evaluateGate(EXPECTED, { ...HEALTHY, moduleCount: 0 }).passed).toBe(false);
    });

    it("fails when no code-generator back end was selected", () => {
        expect(evaluateGate(EXPECTED, { ...HEALTHY, compiler: "  " }).passed).toBe(false);
    });

    it("fails when the engine holds no AppliletProject for this project", () => {
        expect(evaluateGate(EXPECTED, { ...HEALTHY, projectBound: false }).passed).toBe(false);
    });

    it("explains itself: every check carries a reason", () => {
        for (const check of evaluateGate(EXPECTED, UNPOPULATED).checks) {
            expect(check.why.length).toBeGreaterThan(20);
        }
    });
});

describe("crossCheckGate", () => {
    it("is silent when both gates agree", () => {
        expect(crossCheckGate({ passed: true, checks: [] }, true)).toBeNull();
        expect(crossCheckGate({ passed: false, checks: [] }, false)).toBeNull();
    });

    it("reports drift in either direction", () => {
        expect(crossCheckGate({ passed: true, checks: [] }, false)).toMatch(/disagreement/);
        expect(crossCheckGate({ passed: false, checks: [] }, true)).toMatch(/disagreement/);
    });
});

describe("GENERATED_FILE_PATTERN", () => {
    it.each([
        "r_cg_port.c",
        "r_cg_cgc.h",
        "r_cg_port_user.c",
        "r_main.c",
        "r_systeminit.c",
    ])("claims %s", (name) => {
        expect(GENERATED_FILE_PATTERN.test(name)).toBe(true);
    });

    it.each([
        "main.c",
        "iodefine.h",
        "cstart.asm",
        "r_cg_port.c.bak",
        "myr_cg_port.c",
    ])("leaves %s alone", (name) => {
        expect(GENERATED_FILE_PATTERN.test(name)).toBe(false);
    });
});

describe("CODEGEN_BODY", () => {
    it("returns a value, as ScriptRunner requires", () => {
        expect(CODEGEN_BODY).toMatch(/^return \{/m);
    });

    it("survives being wrapped in def __main without stray indentation", () => {
        const script = buildScript(CODEGEN_BODY, { csRoot: "C:\\x" });
        // Every non-blank line of the body must sit inside the function.
        const body = script.slice(script.indexOf("def __main(ARGS):"));
        const strays = body
            .split("\n")
            .slice(1)
            .filter((l) => l.trim() !== "" && !l.startsWith(" ") && !l.startsWith("try:"));
        expect(strays.filter((l) => l.startsWith("import") || l.startsWith("def "))).toEqual([]);
    });

    it("keeps the Windows path separator literal that relpath needs", () => {
        // String.raw must leave this as a two-character escape for Python, not a
        // single backslash, or the snapshot keys come out mangled.
        expect(CODEGEN_BODY).toContain('replace("\\\\", "/")');
    });

    it("never generates unless its own gate passed", () => {
        expect(CODEGEN_BODY).toContain('if ARGS["generate"] and SAFE:');
    });
});
