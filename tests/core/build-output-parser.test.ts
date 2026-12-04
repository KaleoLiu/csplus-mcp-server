import { describe, expect, it } from "vitest";
import {
    type BuildOutcome,
    formatBuildReport,
    parseBuildOutput,
    parseDiagnostics,
} from "../../src/core/build-output-parser.js";

/** Captured verbatim from CubeSuite+.exe /br on the RL78/G13 fixture. */
const FAILED_BUILD = `P:[Notice]
  (100%)Updating dependencies ...
>>>[Warning]
========== Difference information about project ==========

[Warning]
CC-RL V1.10.00 -> V1.16.00

[Warning]
CC-RL (Available)[Compile Options]-[Character encoding of the C++ source file] UTF-8

[Warning]
========================================

[Information]Build Tool
------ Start build(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Information]Build Tool
>r_main.c r_systeminit.c r_cg_cgc.c

[Warning]Build Tool
W0511186:The evaluation period for the option "-Odefault" of CC-RL V1 is valid for the remaining 60 days.

[Error]Build Tool
r_main.c(87):E0520029:Expected an expression

[Information]Build Tool
>cstart.asm stkinit.asm

[Error]Build Tool
------ Build ended(Error:1, Warning:1)(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Error]Build Tool
========== Ended(Success:0 Projects, Failed:1 Projects)(2026/8/4 02:41:35) ==========
`;

const SUCCESSFUL_BUILD = `[Information]Build Tool
------ Start build(Proj, DefaultBuild) ------

[Information]Build Tool
>r_main.c

[Warning]Build Tool
W0561018:The evaluation period of CC-RL V1 is valid for the remaining 60 days.

[Warning]Build Tool
------ Build ended(Error:0, Warning:3)(Proj, DefaultBuild) ------

[Information]Build Tool
========== Ended(Success:1 Projects, Failed:0 Projects)(2026/8/4 02:39:51) ==========
`;

/** Verbatim from `CubeSuite+.exe /bb ZZ_NoSuchMode`. CS+ then faults on the way out. */
const REJECTED_COMMAND_LINE = `>>>N:[Error]
  (E0218002)Illegal command-line options were specified.
  RenesasElectronics.MicomTool.CommandLineArgumentException: A non-existing build mode was specified.(E0218001)
   於 RenesasElectronics.MicomTool.AbstractCuiBuildExecutorBase.Execute()
   於 RenesasElectronics.MicomTool.CuiBuildExecutor.Execute()
   於 RenesasElectronics.MicomTool.SystemManager.Start(IIdeStartupInformationProvider startupInfo)
`;

/** Verbatim from a rebuild with an undefined external symbol. */
const LINK_ERROR = `[Information]Build Tool
------ Start build(Proj, DefaultBuild) ------

[Information]Build Tool
>DefaultBuild\\Proj.abs DefaultBuild\\Proj.mot

[Error]Build Tool
E0562310:Undefined external symbol "_undefined_symbol_for_link_test" referenced in "DefaultBuild\\r_main.obj"

[Information]Build Tool
Renesas Optimizing Linker Abort

[Error]Build Tool
------ Build ended(Error:1, Warning:2)(Proj, DefaultBuild) ------

[Error]Build Tool
========== Ended(Success:0 Projects, Failed:1 Projects)(2026/8/4 22:54:31) ==========
`;

/** Verbatim from a rebuild with a bad mnemonic in stkinit.asm. */
const ASSEMBLY_ERROR = `[Information]Build Tool
>cstart.asm stkinit.asm

[Error]Build Tool
stkinit.asm(11):E0550249:Illegal syntax.

[Error]Build Tool
------ Build ended(Error:1, Warning:1)(Proj, DefaultBuild) ------

[Error]Build Tool
========== Ended(Success:0 Projects, Failed:1 Projects)(2026/8/4 22:55:18) ==========
`;

/**
 * Verbatim from a rebuild with two 32 KB `const` arrays in r_main.c on the
 * R5F100LE fixture (64 KB flash) -- a ROM overflow. Unlike an undefined-symbol
 * link error, rlink also emits a companion warning on the same section.
 */
const ROM_OVERFLOW_LINK_ERROR = `[Information]Build Tool
------ Start build(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Information]Build Tool
>r_main.c r_systeminit.c r_cg_cgc.c r_cg_cgc_user.c r_cg_port.c r_cg_port_user.c r_cg_timer.c r_cg_timer_user.c

[Warning]Build Tool
W0511186:The evaluation period for the option "-Odefault" of CC-RL V1 is valid for the remaining 59 days. After that, it will be implicitly changed to "-Olite". Please consider purchasing the product to continue using "-Odefault".

[Information]Build Tool
>cstart.asm stkinit.asm

[Information]Build Tool
>DefaultBuild\\RL78_G13_Tutorial_Basic_Operation_CC.abs DefaultBuild\\RL78_G13_Tutorial_Basic_Operation_CC.mot

[Warning]Build Tool
W0561018:The evaluation period of CC-RL V1 is valid for the remaining 59 days. After that, functional limit will be applied. Please consider purchasing the product.

[Warning]Build Tool
W0561120:Section address is not assigned to ".const"

[Error]Build Tool
F0563100:Section address overflow out of range : ".const"

[Information]Build Tool
Renesas Optimizing Linker Abort

[Error]Build Tool
------ Build ended(Error:1, Warning:3)(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Error]Build Tool
========== Ended(Success:0 Projects, Failed:1 Projects)(2026/8/5 08:59:56) ==========
`;

/** Verbatim from a build with 5 distinct errors in r_main.c and 1 in r_cg_port_user.c. */
const MULTIPLE_ERRORS_TWO_FILES = `[Information]Build Tool
------ Start build(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Information]Build Tool
>r_main.c r_systeminit.c r_cg_cgc.c r_cg_cgc_user.c r_cg_port.c r_cg_port_user.c r_cg_timer.c r_cg_timer_user.c

[Warning]Build Tool
W0511186:The evaluation period for the option "-Odefault" of CC-RL V1 is valid for the remaining 59 days. After that, it will be implicitly changed to "-Olite". Please consider purchasing the product to continue using "-Odefault".

[Error]Build Tool
r_main.c(50):E0520020:Identifier "undeclared_symbol_multi_test" is undefined

[Error]Build Tool
r_main.c(51):E0520029:Expected an expression

[Error]Build Tool
r_main.c(52):E0520020:Identifier "undeclared_type_multi_test" is undefined

[Error]Build Tool
r_main.c(53):E0520118:A void function may not return a value

[Error]Build Tool
r_main.c(54):E0520100:Duplicate parameter name

[Error]Build Tool
r_cg_port_user.c(48):E0520020:Identifier "another_undeclared_symbol_multi_test" is undefined

[Information]Build Tool
>cstart.asm stkinit.asm

[Error]Build Tool
------ Build ended(Error:6, Warning:1)(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Error]Build Tool
========== Ended(Success:0 Projects, Failed:1 Projects)(2026/8/5 09:00:47) ==========
`;

describe("parseBuildOutput", () => {
    it("detects failure and extracts the diagnostic", () => {
        const out = parseBuildOutput(FAILED_BUILD);
        expect(out.success).toBe(false);
        expect(out.projectsFailed).toBe(1);
        expect(out.diagnostics).toEqual([
            {
                severity: "error",
                code: "E0520029",
                message: "Expected an expression",
                file: "r_main.c",
                line: 87,
            },
        ]);
    });

    it("suppresses CC-RL evaluation-period notices instead of reporting them", () => {
        const out = parseBuildOutput(FAILED_BUILD);
        expect(out.diagnostics.some((d) => d.code === "W0511186")).toBe(false);
        expect(out.suppressed.map((d) => d.code)).toContain("W0511186");
    });

    it("strips the compiler-migration block and flags that it happened", () => {
        const out = parseBuildOutput(FAILED_BUILD);
        expect(out.compilerVersionMigrated).toBe(true);
        // The migration notes must not leak in as diagnostics.
        expect(out.diagnostics).toHaveLength(1);
    });

    it("records the per-project summary and compiled files", () => {
        const out = parseBuildOutput(FAILED_BUILD);
        expect(out.summaries).toEqual([
            {
                project: "RL78_G13_Tutorial_Basic_Operation_CC",
                buildMode: "DefaultBuild",
                errors: 1,
                warnings: 1,
            },
        ]);
        expect(out.compiledFiles).toContain("r_main.c");
        expect(out.compiledFiles).toContain("cstart.asm");
    });

    it("detects success", () => {
        const out = parseBuildOutput(SUCCESSFUL_BUILD);
        expect(out.success).toBe(true);
        expect(out.projectsSucceeded).toBe(1);
        expect(out.diagnostics).toHaveLength(0);
        expect(out.compilerVersionMigrated).toBe(false);
    });

    it("reports failure when CS+ produced no summary at all", () => {
        // e.g. an illegal command line, which CS+ still exits 0 for.
        const out = parseBuildOutput("N:[Error]\n  (E0218002)Illegal command-line options.");
        expect(out.success).toBe(false);
    });

    it("extracts the reason a command line was rejected", () => {
        // Verbatim from `CubeSuite+.exe /bb <mode-that-does-not-exist>`. CS+ states
        // the code differently here than the tool chain does: parenthesised and
        // leading on the summary line, trailing on the line giving the cause.
        // Before this was handled the tool said "build failed" with no reason.
        const out = parseBuildOutput(REJECTED_COMMAND_LINE);
        expect(out.success).toBe(false);
        expect(out.diagnostics).toEqual([
            {
                severity: "error",
                code: "E0218002",
                message: "Illegal command-line options were specified.",
            },
            {
                severity: "error",
                code: "E0218001",
                message: "A non-existing build mode was specified.",
            },
        ]);
    });

    it("does not mistake a .NET stack trace for diagnostics", () => {
        const out = parseBuildOutput(REJECTED_COMMAND_LINE);
        expect(out.diagnostics.some((d) => d.message.includes("Execute()"))).toBe(false);
    });

    it("reports a link error, which carries no file or line", () => {
        const out = parseBuildOutput(LINK_ERROR);
        expect(out.success).toBe(false);
        expect(out.diagnostics).toHaveLength(1);
        expect(out.diagnostics[0]).toMatchObject({ severity: "error", code: "E0562310" });
        expect(out.diagnostics[0]).not.toHaveProperty("file");
        expect(out.diagnostics[0]).not.toHaveProperty("line");
        // rlink names the object file inside the message instead.
        expect(out.diagnostics[0].message).toContain("r_main.obj");
    });

    it("reports an assembler error with its file and line", () => {
        const out = parseBuildOutput(ASSEMBLY_ERROR);
        expect(out.success).toBe(false);
        expect(out.diagnostics).toEqual([
            {
                severity: "error",
                code: "E0550249",
                message: "Illegal syntax.",
                file: "stkinit.asm",
                line: 11,
            },
        ]);
    });

    it("reports a ROM overflow (F-code fatal) link error with no file or line", () => {
        const out = parseBuildOutput(ROM_OVERFLOW_LINK_ERROR);
        expect(out.success).toBe(false);
        // The companion "Section address is not assigned" warning is toolchain-level
        // noise, not a licence notice, so it must still be reported, not suppressed.
        expect(out.diagnostics).toEqual([
            {
                severity: "warning",
                code: "W0561120",
                message: 'Section address is not assigned to ".const"',
            },
            {
                severity: "error",
                code: "F0563100",
                message: 'Section address overflow out of range : ".const"',
            },
        ]);
        expect(out.diagnostics[1]).not.toHaveProperty("file");
        expect(out.diagnostics[1]).not.toHaveProperty("line");
    });

    it("does not invent a file/line for the F-code, and does not drop the linker-abort note", () => {
        const out = parseBuildOutput(ROM_OVERFLOW_LINK_ERROR);
        // "Renesas Optimizing Linker Abort" is an [Information] line with no code;
        // it must not be misparsed as a diagnostic.
        expect(out.diagnostics.some((d) => d.message.includes("Linker Abort"))).toBe(false);
    });

    it("reports every error from multiple simultaneous errors across two files, none swallowed", () => {
        const out = parseBuildOutput(MULTIPLE_ERRORS_TWO_FILES);
        expect(out.success).toBe(false);
        expect(out.diagnostics).toEqual([
            {
                severity: "error",
                code: "E0520020",
                message: 'Identifier "undeclared_symbol_multi_test" is undefined',
                file: "r_main.c",
                line: 50,
            },
            {
                severity: "error",
                code: "E0520029",
                message: "Expected an expression",
                file: "r_main.c",
                line: 51,
            },
            {
                severity: "error",
                code: "E0520020",
                message: 'Identifier "undeclared_type_multi_test" is undefined',
                file: "r_main.c",
                line: 52,
            },
            {
                severity: "error",
                code: "E0520118",
                message: "A void function may not return a value",
                file: "r_main.c",
                line: 53,
            },
            {
                severity: "error",
                code: "E0520100",
                message: "Duplicate parameter name",
                file: "r_main.c",
                line: 54,
            },
            {
                severity: "error",
                code: "E0520020",
                message: 'Identifier "another_undeclared_symbol_multi_test" is undefined',
                file: "r_cg_port_user.c",
                line: 48,
            },
        ]);
        // The summary's own tally must agree with the diagnostics list length.
        expect(out.summaries[0].errors).toBe(
            out.diagnostics.filter((d) => d.severity === "error").length,
        );
    });
});

describe("parseDiagnostics", () => {
    it("parses direct ccrl.exe output", () => {
        const { diagnostics, suppressed } = parseDiagnostics(
            "r_main.c(87):E0520029:Expected an expression\n" +
                'W0511186:The evaluation period for the option "-Odefault" ...',
        );
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].file).toBe("r_main.c");
        expect(suppressed).toHaveLength(1);
    });

    it("classifies severity from the message-code prefix", () => {
        const { diagnostics } = parseDiagnostics(
            "a.c(1):E0000001:err\nb.c(2):W0000002:warn\nc.c(3):M0000003:info",
        );
        expect(diagnostics.map((d) => d.severity)).toEqual(["error", "warning", "info"]);
    });
});

describe("formatBuildReport diagnostic cap", () => {
    /** A build whose diagnostics are dominated by repeated warnings. */
    function outcomeWith(errors: number, warnings: number): BuildOutcome {
        return {
            success: errors === 0,
            diagnostics: [
                ...Array.from({ length: warnings }, (_, i) => ({
                    severity: "warning" as const,
                    code: "W0511186",
                    message: `noise ${i}`,
                    file: "x.c",
                    line: i + 1,
                })),
                ...Array.from({ length: errors }, (_, i) => ({
                    severity: "error" as const,
                    code: "E0520268",
                    message: `real problem ${i}`,
                    file: "r_main.c",
                    line: i + 1,
                })),
            ],
            summaries: [],
            projectsSucceeded: errors === 0 ? 1 : 0,
            projectsFailed: errors === 0 ? 0 : 1,
            compiledFiles: [],
            compilerVersionMigrated: false,
            suppressed: [],
        };
    }

    it("lists everything when the count is reasonable", () => {
        const report = formatBuildReport(outcomeWith(2, 5));
        expect(report).not.toMatch(/and \d+ more diagnostic/);
        expect(report.match(/real problem/g)).toHaveLength(2);
    });

    it("truncates a flood rather than emitting thousands of lines", () => {
        const report = formatBuildReport(outcomeWith(0, 1000));
        expect(report).toMatch(/and 800 more diagnostic\(s\)/);
        expect(report.split("\n").length).toBeLessThan(220);
    });

    it("keeps every error visible even when warnings would fill the quota", () => {
        // The whole point: the reason the build failed must not be pushed out
        // by a stale include path's worth of duplicate warnings.
        const report = formatBuildReport(outcomeWith(3, 1000));
        expect(report.match(/real problem/g)).toHaveLength(3);
    });
});
