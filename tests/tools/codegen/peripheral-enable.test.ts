import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import { buildScript } from "../../../src/core/script-runner.js";
import { CODEGEN_BOOTSTRAP } from "../../../src/scripts/codegen-script.js";
import { ENABLE_BODY, NORMALISE_BODY } from "../../../src/scripts/peripheral-enable-script.js";
import * as enablePeripheral from "../../../src/tools/codegen/csplus-enable-peripheral.js";

const handler = enablePeripheral.createHandler(loadConfig());

const FIXTURE = join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "fixtures",
    "sample-project",
    "RL78_G13_Tutorial_Basic_Operation_CC.mtpj",
);

let dir: string;

function text(result: CallToolResult): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-enable-"));
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("csplus_enable_peripheral guards", () => {
    it("rejects a project file that is not there", async () => {
        const result = await handler({
            projectPath: join(dir, "nope.mtpj"),
            peripherals: ["ADC"],
        });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/not found/);
    });

    it("rejects a file with no Code Generator payload", async () => {
        const path = join(dir, "plain.mtpj");
        writeFileSync(path, "<Project><DeviceName>R5F100LE</DeviceName></Project>", "utf-8");
        const result = await handler({ projectPath: path, peripherals: ["ADC"] });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/No Code Generator payload/);
    });

    it("refuses Overwrite mode, where enabling would destroy user code everywhere", async () => {
        // Enabling regenerates every file, not just the peripheral's own, so in
        // Overwrite mode one added peripheral costs all the hand-written code.
        const source = readFileSync(FIXTURE, "utf-8");
        const path = join(dir, "overwrite.mtpj");
        writeFileSync(
            path,
            source.replace(
                '&lt;GenerateType Name="GenerateType" Text="Merge" /&gt;',
                '&lt;GenerateType Name="GenerateType" Text="Overwrite" /&gt;',
            ),
            "utf-8",
        );
        const result = await handler({ projectPath: path, peripherals: ["ADC"] });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/Overwrite/);
        expect(text(result)).toMatch(/generate:false/);
    });
});

describe("ENABLE_BODY", () => {
    it("reuses the bootstrap rather than copying the seven stages", () => {
        expect(ENABLE_BODY.startsWith(CODEGEN_BOOTSTRAP)).toBe(true);
        expect(NORMALISE_BODY.startsWith(CODEGEN_BOOTSTRAP)).toBe(true);
    });

    it("refuses to touch anything when the safety gate failed", () => {
        // The bootstrap's gate is the only thing standing between a half-loaded
        // engine and a project rewritten from the wrong device model.
        expect(ENABLE_BODY).toMatch(/if not SAFE:\s*\n\s*return result/);
        expect(NORMALISE_BODY).toMatch(/if not SAFE:\s*\n\s*return result/);
    });

    it("loads the stored settings before saving anything", () => {
        // Without GetSetting the freshly built controls hold defaults, and
        // SaveModule writes those over an already-configured peripheral --
        // measured: PORT silently lost R_PORT_Create.
        const getSetting = ENABLE_BODY.indexOf('api("GetSetting"');
        const saveSetting = ENABLE_BODY.indexOf('api("SaveSetting"');
        const saveModule = ENABLE_BODY.indexOf('api("SaveModule"');
        expect(getSetting).toBeGreaterThan(0);
        expect(getSetting).toBeLessThan(saveSetting);
        expect(getSetting).toBeLessThan(saveModule);
    });

    it("resolves the usage overloads by parameter type, never by arity", () => {
        // Both SetFuncUsage overloads take two arguments and they do opposite
        // jobs: (String, Boolean) turns one function on, (String,
        // StringCollection) replaces a macro's whole used set. Picking by arity
        // gets whichever the runtime happens to return first.
        expect(ENABLE_BODY).toContain('api("SetFuncUsage", [fn, True], ["String", "Boolean"])');
        expect(ENABLE_BODY).toContain(
            'api("SetFuncUsage", [macro, empty], ["String", "StringCollection"])',
        );
        expect(ENABLE_BODY).toContain('api("SetFileUsage", [f, enable], ["String", "Boolean"])');
    });

    it("applies the usage flags after SaveModule, not before", () => {
        // SaveModule re-derives them from the macro controls and writes them
        // back, so anything set earlier is silently undone -- measured: a
        // cleared WDT came back as InUse="2".
        const saveModule = ENABLE_BODY.indexOf('api("SaveModule"');
        const clear = ENABLE_BODY.indexOf("_clear_usage(name, groups)");
        expect(saveModule).toBeGreaterThan(0);
        expect(clear).toBeGreaterThan(saveModule);
    });

    it("collects the grouping levels as well as the functions", () => {
        // The StringCollection overload takes a macro or channel name, so the
        // clear has to know them; the functions alone are not enough.
        expect(ENABLE_BODY).toContain("_collect_groups(file_el, groups)");
    });

    it("reports a peripheral the engine does not know instead of skipping it", () => {
        // Silently skipping is how a round-trip that checked nothing came back
        // reporting every value as accepted.
        expect(NORMALISE_BODY).toContain('result["unknown"].append(name)');
    });

    it("saves the project after generating, not only before", () => {
        // Code Generator registers the files it creates in the in-memory project;
        // a save that happened before generation does not persist that.
        const generate = ENABLE_BODY.indexOf("tool.Generate()");
        const lastSave = ENABLE_BODY.lastIndexOf("project.Save()");
        expect(generate).toBeGreaterThan(0);
        expect(lastSave).toBeGreaterThan(generate);
    });

    it("survives being wrapped in def __main", () => {
        const script = buildScript(ENABLE_BODY, { csRoot: "C:\\x" });
        const body = script.slice(script.indexOf("def __main(ARGS):"));
        const strays = body
            .split("\n")
            .slice(1)
            .filter((l) => l.trim() !== "" && !l.startsWith(" ") && !l.startsWith("try:"));
        expect(strays.filter((l) => l.startsWith("def ") || l.startsWith("import"))).toEqual([]);
    });
});

describe("NORMALISE_BODY", () => {
    it("round-trips through the controls, which is where values are dropped", () => {
        const get = NORMALISE_BODY.indexOf('api("GetSetting"');
        const save = NORMALISE_BODY.indexOf('api("SaveSetting"');
        expect(get).toBeGreaterThan(0);
        expect(get).toBeLessThan(save);
    });

    it("falls back to every peripheral when none is named", () => {
        expect(NORMALISE_BODY).toContain('wanted = ARGS["peripherals"] or sorted(');
    });
});

describe("DMAC, which the engine cannot switch", () => {
    it("refuses generate:false rather than guessing which spelling this part takes", async () => {
        // Its switch is Operation on a G13, MODULE_USED on an L12 and
        // DMA_MODULE_USED on a G1A, and a part keeps the wrong one in silence:
        // the project saves, generates and compiles, and R_DMAC0_Create comes
        // out empty. The generated driver is the only signal, so with nothing
        // generated there is nothing to choose by.
        const project = join(dir, "dmac-no-generate.mtpj");
        writeFileSync(project, readFileSync(FIXTURE, "utf-8"), "utf-8");
        const result = await handler({
            projectPath: project,
            peripherals: ["DMAC"],
            generate: false,
        });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain("MODULE_USED");
        expect(text(result)).toContain("empty R_DMAC0_Create");
    });

    // Switching it *off* with generate:false is deliberately not refused -- off
    // needs no choice of spelling, and refusing would block the only way to undo
    // an enable. That is not tested here: reaching the check requires getting
    // past it into the engine, and every test under tests/ runs without starting
    // CS+. It is covered in tools/device-survey instead.
});
