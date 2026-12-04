import { describe, expect, it } from "vitest";
import {
    type BuildStep,
    parseBolOutput,
    toCompileCommands,
    tokenizeArgs,
} from "../../src/core/bol-parser.js";
import { hoistCommonOptions } from "../../src/tools/build/csplus-get-build-options.js";

/** Captured verbatim from CubeSuite+.exe /bol on the RL78/G13 fixture. */
const BOL = String.raw`>>>[Information]Build Tool
========== Build option list(2026/8/4 02:42:17) ==========

------ Start build option list(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Setting state of common options]

r_main.c r_systeminit.c : C:\Program Files (x86)\Renesas Electronics\CS+\CC\CC-RL\V1.16.00\Bin\ccrl.exe r_main.c r_systeminit.c -cpu=S2 -obj_path=DefaultBuild "-dev=C:\Program Files (x86)\Renesas Electronics\CS+\CC\Device\RL78\Devicefile\DR5F100LE.DVF" -g -I . -c -msg_lang=english

cstart.asm stkinit.asm : C:\Program Files (x86)\Renesas Electronics\CS+\CC\CC-RL\V1.16.00\Bin\ccrl.exe cstart.asm stkinit.asm -cpu=S2 -obj_path=DefaultBuild "-dev=C:\Program Files (x86)\Renesas Electronics\CS+\CC\Device\RL78\Devicefile\DR5F100LE.DVF" -g -c -msg_lang=english

DefaultBuild\app.abs DefaultBuild\app.mot : C:\Program Files (x86)\Renesas Electronics\CS+\CC\CC-RL\V1.16.00\Bin\rlink.exe -subcommand=DefaultBuild\app.clnk

------ Build option list ended(Error:0, Warning:0)(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------
`;

describe("tokenizeArgs", () => {
    it("keeps quoted values containing spaces together and drops the quotes", () => {
        expect(tokenizeArgs('-a "C:\\Program Files\\x.DVF" -b')).toEqual([
            "-a",
            "C:\\Program Files\\x.DVF",
            "-b",
        ]);
    });
});

describe("parseBolOutput", () => {
    const result = parseBolOutput(BOL);

    it("identifies the project and build mode", () => {
        expect(result.project).toBe("RL78_G13_Tutorial_Basic_Operation_CC");
        expect(result.buildMode).toBe("DefaultBuild");
    });

    it("finds one compile, one assemble and one link step", () => {
        expect(result.steps.map((s) => s.kind)).toEqual(["compile", "assemble", "link"]);
    });

    it("extracts the tool path even though it contains spaces and is unquoted", () => {
        expect(result.steps[0].tool).toBe(
            "C:\\Program Files (x86)\\Renesas Electronics\\CS+\\CC\\CC-RL\\V1.16.00\\Bin\\ccrl.exe",
        );
    });

    it("extracts cpu, device file, object path and include paths", () => {
        const compile = result.steps[0];
        expect(compile.cpu).toBe("S2");
        expect(compile.objPath).toBe("DefaultBuild");
        expect(compile.deviceFile).toContain("DR5F100LE.DVF");
        expect(compile.includePaths).toEqual(["."]);
        expect(compile.sources).toEqual(["r_main.c", "r_systeminit.c"]);
    });

    it("splits CC-RL's comma-packed -D and -I switches into separate entries", () => {
        // CS+ emits every macro in one -D, comma separated.
        const withMacros = BOL.replace("-g -I . -c", "-g -I .,my_inc -D MCP_TEST=1,FEATURE_X -c");
        const step = parseBolOutput(withMacros).steps[0];
        expect(step.defines).toEqual(["MCP_TEST=1", "FEATURE_X"]);
        expect(step.includePaths).toEqual([".", "my_inc"]);
    });

    it("records the linker subcommand file", () => {
        const link = result.steps[2];
        expect(link.subcommandFile).toBe("DefaultBuild\\app.clnk");
        expect(link.sources).toEqual([]);
    });
});

describe("toCompileCommands", () => {
    const steps = parseBolOutput(BOL).steps;

    it("emits one clang entry per source file, skipping the link step", () => {
        const entries = toCompileCommands(steps, {
            directory: "C:\\proj",
            extraIncludePaths: ["C:\\ccrl\\inc"],
        });
        expect(entries.map((e) => e.file)).toEqual([
            "r_main.c",
            "r_systeminit.c",
            "cstart.asm",
            "stkinit.asm",
        ]);
        expect(entries[0].arguments).toEqual([
            "clang",
            "-c",
            "-I",
            ".",
            "-I",
            "C:\\ccrl\\inc",
            "r_main.c",
        ]);
        expect(entries[0].directory).toBe("C:\\proj");
    });

    it("keeps the real CC-RL invocation in verbatim mode, one source at a time", () => {
        const entries = toCompileCommands(steps, {
            directory: "C:\\proj",
            clangCompatible: false,
        });
        expect(entries[0].arguments[0]).toContain("ccrl.exe");
        expect(entries[0].arguments).toContain("-cpu=S2");
        // The other source of the same step must not leak into this entry.
        expect(entries[0].arguments).not.toContain("r_systeminit.c");
        expect(entries[0].arguments.at(-1)).toBe("r_main.c");
    });
});

describe("hoistCommonOptions", () => {
    function step(kind: BuildStep["kind"], includePaths: string[], defines: string[]): BuildStep {
        return {
            kind,
            tool: "ccrl.exe",
            args: [],
            outputs: [],
            sources: [],
            includePaths,
            defines,
        };
    }

    it("lifts out what every compile step shares and leaves the rest per step", () => {
        const { common, steps } = hoistCommonOptions([
            step("compile", ["inc", "cg"], ["DEBUG"]),
            step("compile", ["inc", "cg", "mine"], ["DEBUG", "MINE"]),
        ]);
        expect(common).toEqual({ includePaths: ["inc", "cg"], defines: ["DEBUG"] });
        expect(steps[0].includePaths).toEqual([]);
        expect(steps[1].includePaths).toEqual(["mine"]);
        expect(steps[1].defines).toEqual(["MINE"]);
    });

    it("hoists nothing when the compile steps have nothing in common", () => {
        const { common } = hoistCommonOptions([
            step("compile", ["a"], []),
            step("compile", ["b"], []),
        ]);
        expect(common).toEqual({ includePaths: [], defines: [] });
    });

    it("ignores the link step when deciding what is common", () => {
        // The linker is given different paths from the compiler, so folding it in
        // would report a compile step as having options it was never given.
        const { common, steps } = hoistCommonOptions([
            step("compile", ["inc"], []),
            step("compile", ["inc"], []),
            step("link", ["libdir"], []),
        ]);
        expect(common.includePaths).toEqual(["inc"]);
        // The link step keeps its own path: it was never part of the common set.
        expect(steps[2].includePaths).toEqual(["libdir"]);
    });

    it("survives a build with no compile steps at all", () => {
        const { common, steps } = hoistCommonOptions([step("link", ["libdir"], [])]);
        expect(common).toEqual({ includePaths: [], defines: [] });
        expect(steps[0].includePaths).toEqual(["libdir"]);
    });
});
