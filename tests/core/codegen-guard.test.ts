import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config.js";
import {
    analyseGeneratedFile,
    findRiskyEdits,
    findUserCodeRegions,
    isLineEditable,
    readGenerateMode,
} from "../../src/core/codegen-guard.js";
import * as checkGeneratedCode from "../../src/tools/codegen/csplus-check-generated-code.js";
import * as listUserCodeRegions from "../../src/tools/codegen/csplus-list-user-code-regions.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, "..", "..", "fixtures");

function textOf(result: CallToolResult): string {
    const first = result.content[0];
    return first && first.type === "text" ? first.text : "";
}

/** Shaped like real CS+ Code Generator output (see fixtures/sample-project/r_cg_port_user.c). */
const GENERATED = [
    "/* Code Generator for RL78/G13 V2.03.01.03 */", // 1
    '#include "r_cg_macrodriver.h"', // 2
    "/* Start user code for include. Do not edit comment generated here */", // 3
    '#include "my_app.h"', // 4
    "/* End user code. Do not edit comment generated here */", // 5
    "void R_PORT_Create(void)", // 6
    "{", // 7
    "    P0 = 0U;", // 8
    "}", // 9
    "/* Start user code for adding. Do not edit comment generated here */", // 10
    "/* End user code. Do not edit comment generated here */", // 11
].join("\n");

describe("findUserCodeRegions", () => {
    const regions = findUserCodeRegions(GENERATED);

    it("finds every region with its section name", () => {
        expect(regions.map((r) => r.section)).toEqual(["include", "adding"]);
    });

    it("reports the editable line span, excluding the marker lines", () => {
        expect(regions[0]).toMatchObject({
            startLine: 3,
            endLine: 5,
            firstEditableLine: 4,
            lastEditableLine: 4,
            content: '#include "my_app.h"',
        });
    });

    it("marks an empty region by an inverted editable span", () => {
        const empty = regions[1];
        expect(empty.startLine).toBe(10);
        expect(empty.endLine).toBe(11);
        expect(empty.firstEditableLine).toBeGreaterThan(empty.lastEditableLine);
        expect(empty.content).toBe("");
    });

    it("ignores an unterminated Start marker rather than treating the rest as editable", () => {
        const broken = "/* Start user code for x. Do not edit comment generated here */\nint a;";
        expect(findUserCodeRegions(broken)).toEqual([]);
    });
});

describe("marker pairing integrity (unbalancedMarkers)", () => {
    it("is zero for well-formed markers", () => {
        const info = analyseGeneratedFile("r_cg_port.c", GENERATED);
        expect(info.unbalancedMarkers).toBe(0);
    });

    it("counts a Start with no End, and does not turn the rest of the file editable", () => {
        const broken = [
            "int before;",
            "/* Start user code for x. Do not edit comment generated here */",
            "int trailing_stuff;",
            "int more_trailing_stuff;",
        ].join("\n");
        const info = analyseGeneratedFile("r_cg_x.c", broken);
        expect(info.regions).toEqual([]);
        expect(info.unbalancedMarkers).toBe(1);
        // Nothing after the dangling Start becomes editable.
        expect(isLineEditable(info.regions, 3)).toBe(false);
        expect(isLineEditable(info.regions, 4)).toBe(false);
    });

    it("counts an End with no Start, and does not retroactively open a region", () => {
        const broken = [
            "int a;",
            "/* End user code. Do not edit comment generated here */",
            "int b;",
        ].join("\n");
        const info = analyseGeneratedFile("r_cg_x.c", broken);
        expect(info.regions).toEqual([]);
        expect(info.unbalancedMarkers).toBe(1);
    });

    it("drops the first of two Starts before one End, and counts it as broken", () => {
        const twoStarts = [
            "/* Start user code for a. Do not edit comment generated here */",
            "int first;",
            "/* Start user code for b. Do not edit comment generated here */",
            "int second;",
            "/* End user code. Do not edit comment generated here */",
        ].join("\n");
        const info = analyseGeneratedFile("r_cg_x.c", twoStarts);
        expect(info.regions).toHaveLength(1);
        expect(info.regions[0]).toMatchObject({ section: "b", content: "int second;" });
        expect(info.unbalancedMarkers).toBe(1);
        // "first;" sat between the abandoned Start and the surviving one: never editable.
        expect(isLineEditable(info.regions, 2)).toBe(false);
    });

    it("recovers the well-formed pair after an out-of-order leading End", () => {
        const outOfOrder = [
            "/* End user code. Do not edit comment generated here */",
            "/* Start user code for a. Do not edit comment generated here */",
            "int ok;",
            "/* End user code. Do not edit comment generated here */",
        ].join("\n");
        const info = analyseGeneratedFile("r_cg_x.c", outOfOrder);
        expect(info.regions).toHaveLength(1);
        expect(info.regions[0]).toMatchObject({ section: "a", content: "int ok;" });
        expect(info.unbalancedMarkers).toBe(1);
    });
});

describe("non-empty user regions", () => {
    it("captures multi-line content, blank lines and nested comments verbatim", () => {
        const rich = [
            "/* Start user code for global. Do not edit comment generated here */",
            "int counter = 0;",
            "",
            "/* TODO: revisit this later */",
            "void tick(void) { counter++; }",
            "/* End user code. Do not edit comment generated here */",
        ].join("\n");
        const regions = findUserCodeRegions(rich);
        expect(regions).toHaveLength(1);
        expect(regions[0].content).toBe(
            [
                "int counter = 0;",
                "",
                "/* TODO: revisit this later */",
                "void tick(void) { counter++; }",
            ].join("\n"),
        );
    });

    it(
        "a marker-lookalike inside a string literal is read as a real marker " +
            "(the parser is a plain text scan, same as the generator itself appears to be -- " +
            "see the codegen-probe fixture comment; not special-cased, see findUserCodeRegions doc)",
        () => {
            const trap = [
                "/* Start user code for global. Do not edit comment generated here */",
                'const char *msg = "/* End user code. Do not edit comment generated here */";',
                "int after_the_fake_end;",
                "/* End user code. Do not edit comment generated here */",
            ].join("\n");
            const info = analyseGeneratedFile("r_cg_x.c", trap);
            // The literal's text closes the region one line early...
            expect(info.regions).toHaveLength(1);
            expect(info.regions[0].content).toBe("");
            // ...which orphans the real End marker below it.
            expect(info.unbalancedMarkers).toBe(1);
            // The consequence a caller actually cares about: code placed after the
            // fake End is NOT protected, even though it reads as "inside" the block.
            expect(isLineEditable(info.regions, 3)).toBe(false);
        },
    );
});

describe("line endings and encoding", () => {
    const baseline = findUserCodeRegions(GENERATED);

    it("CRLF line endings parse identically to LF", () => {
        const crlf = GENERATED.split("\n").join("\r\n");
        expect(findUserCodeRegions(crlf)).toEqual(baseline);
    });

    it("mixed CRLF/LF within the same file parses identically", () => {
        const lines = GENERATED.split("\n");
        const mixed = lines
            .map((l, i) => l + (i < lines.length - 1 ? (i % 2 === 0 ? "\r\n" : "\n") : ""))
            .join("");
        expect(findUserCodeRegions(mixed)).toEqual(baseline);
    });

    it("no trailing newline parses identically to one with a trailing newline", () => {
        // GENERATED itself already has no trailing newline; check the reverse too.
        expect(findUserCodeRegions(GENERATED)).toEqual(findUserCodeRegions(`${GENERATED}\n`));
    });

    it("a leading UTF-8 BOM is stripped and does not shift line numbers", () => {
        const withBom = `﻿${GENERATED}`;
        expect(findUserCodeRegions(withBom)).toEqual(baseline);

        const info = analyseGeneratedFile("r_cg_port.c", withBom);
        const plain = analyseGeneratedFile("r_cg_port.c", GENERATED);
        expect(info.totalLines).toBe(plain.totalLines);
        expect(info.isGenerated).toBe(true);
        expect(info.unbalancedMarkers).toBe(0);
    });

    it("findRiskyEdits agrees across a CRLF current vs an LF reference", () => {
        const regions = findUserCodeRegions(GENERATED);
        const crlfEdited = GENERATED.replace('#include "my_app.h"', '#include "other.h"')
            .split("\n")
            .join("\r\n");
        // Edit is inside the "include" region: still not risky, encoding aside.
        expect(findRiskyEdits(crlfEdited, GENERATED, regions)).toEqual([]);

        const crlfProtectedEdit = GENERATED.replace("    P0 = 0U;", "    P0 = 0xFFU;")
            .split("\n")
            .join("\r\n");
        const risky = findRiskyEdits(crlfProtectedEdit, GENERATED, regions);
        expect(risky).toHaveLength(1);
        expect(risky[0].line).toBe(8);
    });
});

describe("isLineEditable", () => {
    const regions = findUserCodeRegions(GENERATED);

    it("treats the marker lines themselves as protected", () => {
        expect(isLineEditable(regions, 3)).toBe(false);
        expect(isLineEditable(regions, 5)).toBe(false);
    });

    it("treats the line between markers as editable", () => {
        expect(isLineEditable(regions, 4)).toBe(true);
    });

    it("treats generated body code as protected", () => {
        expect(isLineEditable(regions, 8)).toBe(false);
    });
});

describe("analyseGeneratedFile", () => {
    it("recognises generated output and complements the regions", () => {
        const info = analyseGeneratedFile("r_cg_port.c", GENERATED);
        expect(info.isGenerated).toBe(true);
        expect(info.regions).toHaveLength(2);
        expect(info.unbalancedMarkers).toBe(0);
        // Protected: 1..3 (up to and including the Start marker), 5..10, 11..11
        expect(info.protectedRanges).toEqual([
            { from: 1, to: 3 },
            { from: 5, to: 10 },
            { from: 11, to: 11 },
        ]);
    });

    it("does not flag an ordinary hand-written file", () => {
        const info = analyseGeneratedFile("my_app.c", "int main(void) { return 0; }\n");
        expect(info.isGenerated).toBe(false);
        expect(info.regions).toEqual([]);
    });

    it("flags a generated file by name even with no banner", () => {
        const info = analyseGeneratedFile("r_systeminit.c", "void x(void){}");
        expect(info.isGenerated).toBe(true);
    });
});

describe("readGenerateMode", () => {
    // The setting lives inside the escaped Code Generator block of the .mtpj.
    const mtpj = (value: string) =>
        `<CubeSuiteProject>&lt;CodePath Name="CodePath" Text=".\\" /&gt; ` +
        `&lt;GenerateType Name="GenerateType" Text="${value}" /&gt;</CubeSuiteProject>`;

    it("reads Merge, where the user-code markers do protect their contents", () => {
        const info = readGenerateMode(mtpj("Merge"));
        expect(info.mode).toBe("Merge");
        expect(info.userCodeProtected).toBe(true);
    });

    it("reads Overwrite, where nothing in a generated file is safe", () => {
        const info = readGenerateMode(mtpj("Overwrite"));
        expect(info.mode).toBe("Overwrite");
        expect(info.userCodeProtected).toBe(false);
        expect(info.summary).toMatch(/separate \.c file/i);
    });

    it("assumes the protective case when the setting cannot be found", () => {
        const info = readGenerateMode("<CubeSuiteProject></CubeSuiteProject>");
        expect(info.mode).toBe("unknown");
        expect(info.raw).toBeNull();
        // Erring towards "markers protect you" keeps the advice conservative:
        // it still forbids editing outside them.
        expect(info.userCodeProtected).toBe(true);
    });
});

describe("findRiskyEdits", () => {
    const regions = findUserCodeRegions(GENERATED);

    it("ignores changes made inside a user region", () => {
        const edited = GENERATED.replace('#include "my_app.h"', '#include "other.h"');
        expect(findRiskyEdits(edited, GENERATED, regions)).toEqual([]);
    });

    it("reports changes made outside the user regions", () => {
        const edited = GENERATED.replace("    P0 = 0U;", "    P0 = 0xFFU; /* my tweak */");
        const risky = findRiskyEdits(edited, GENERATED, regions);
        expect(risky).toHaveLength(1);
        expect(risky[0].line).toBe(8);
        expect(risky[0].text).toContain("my tweak");
    });

    describe("with inserted/deleted lines", () => {
        it("inserting a second line inside a user region does not cascade false positives below it", () => {
            // A realistic edit: the whole point of the "include" region is to add
            // lines like this. A naive index-by-index compare would previously
            // flag every generated line from here to EOF as "changed", because
            // they all shift down by one index.
            const lines = GENERATED.split("\n");
            const includeEndIdx = lines.indexOf(
                "/* End user code. Do not edit comment generated here */",
            );
            lines.splice(includeEndIdx, 0, '#include "another.h"');
            const edited = lines.join("\n");

            const editedRegions = findUserCodeRegions(edited);
            expect(findRiskyEdits(edited, GENERATED, editedRegions)).toEqual([]);
        });

        it("an inserted line outside any region is reported once, by its own line number", () => {
            const edited = `// shifted top-of-file comment\n${GENERATED}`;
            const editedRegions = findUserCodeRegions(edited);
            const risky = findRiskyEdits(edited, GENERATED, editedRegions);
            expect(risky).toEqual([{ line: 1, text: "// shifted top-of-file comment" }]);
        });

        it("deleting a protected line entirely is reported as a removal, not a wall of noise", () => {
            const edited = GENERATED.replace("    P0 = 0U;\n", "");
            const editedRegions = findUserCodeRegions(edited);
            const risky = findRiskyEdits(edited, GENERATED, editedRegions);
            expect(risky).toEqual([{ line: 8, text: "(line removed)" }]);
        });

        it("deleting a line inside a user region is not risky", () => {
            const withTwoLines = GENERATED.replace(
                '#include "my_app.h"',
                '#include "my_app.h"\n#include "temp.h"',
            );
            const editedRegions = findUserCodeRegions(withTwoLines);
            // Now remove the second line again -- purely inside the region.
            const backToOne = withTwoLines.replace('\n#include "temp.h"', "");
            const backRegions = findUserCodeRegions(backToOne);
            expect(findRiskyEdits(backToOne, withTwoLines, backRegions)).toEqual([]);
            // Sanity: editedRegions had the extra include inside the region too.
            expect(editedRegions[0].content).toContain("temp.h");
        });
    });
});

describe("marker pairing: same section name twice", () => {
    it("two well-formed regions sharing a section name stay separate, keyed by position not name", () => {
        // Real files do this: r_main.c has two unnamed "Start user code." regions
        // (see the fixture test below). Nothing about the parser deduplicates or
        // merges by section name -- position is the only identity that matters.
        const source = [
            "/* Start user code for adding. Do not edit comment generated here */",
            "int first_block;",
            "/* End user code. Do not edit comment generated here */",
            "int generated_in_between;",
            "/* Start user code for adding. Do not edit comment generated here */",
            "int second_block;",
            "/* End user code. Do not edit comment generated here */",
        ].join("\n");
        const info = analyseGeneratedFile("r_cg_x.c", source);
        expect(info.unbalancedMarkers).toBe(0);
        expect(info.regions).toHaveLength(2);
        expect(info.regions.map((r) => r.section)).toEqual(["adding", "adding"]);
        expect(info.regions[0].content).toBe("int first_block;");
        expect(info.regions[1].content).toBe("int second_block;");
        // The generated line between the two regions is not swallowed into either.
        expect(isLineEditable(info.regions, 4)).toBe(false);
    });
});

describe("non-empty user regions: whitespace-only content", () => {
    it("preserves whitespace-only content verbatim rather than treating it as empty", () => {
        const source = [
            "/* Start user code for global. Do not edit comment generated here */",
            "    ",
            "\t",
            "/* End user code. Do not edit comment generated here */",
        ].join("\n");
        const regions = findUserCodeRegions(source);
        expect(regions).toHaveLength(1);
        expect(regions[0].content).toBe("    \n\t");
        // Whitespace-only is still "content present" -- firstEditableLine/lastEditableLine
        // must NOT report it as the empty (inverted-span) case.
        expect(regions[0].firstEditableLine).toBeLessThanOrEqual(regions[0].lastEditableLine);
    });

    it("a line that merely resembles a marker (wrong wording) does not truncate the region", () => {
        const source = [
            "/* Start user code for global. Do not edit comment generated here */",
            "// Start user code -- just a comment, not the real marker text",
            "int x;",
            "/* End user code. Do not edit comment generated here */",
        ].join("\n");
        const info = analyseGeneratedFile("r_cg_x.c", source);
        expect(info.unbalancedMarkers).toBe(0);
        expect(info.regions).toHaveLength(1);
        expect(info.regions[0].content).toBe(
            "// Start user code -- just a comment, not the real marker text\nint x;",
        );
    });
});

/** Every file the Code Generator owns, mirroring the private GENERATED_NAME pattern in codegen-guard.ts. */
const GENERATED_FILE_NAME = /^(r_cg_.*\.(c|h)|r_systeminit\.c|r_main\.c)$/i;

function generatedFileNamesIn(dir: string): string[] {
    return readdirSync(dir).filter((f) => GENERATED_FILE_NAME.test(f));
}

describe("every generated file in fixtures/sample-project", () => {
    const dir = join(FIXTURES_DIR, "sample-project");
    const names = generatedFileNamesIn(dir);

    it("the fixture actually has generated files to exercise (sanity check on the test itself)", () => {
        expect(names.length).toBeGreaterThan(0);
    });

    for (const name of names) {
        it(`${name}: markers pair up cleanly and regions are ordered without overlap`, () => {
            const source = readFileSync(join(dir, name), "utf-8");
            const info = analyseGeneratedFile(name, source);

            expect(info.isGenerated).toBe(true);
            expect(info.unbalancedMarkers).toBe(0);

            // Cross-check the marker count against a plain-text count taken
            // independently of the guard's own regexes. These are pristine
            // generator outputs (no string-literal traps), so every occurrence
            // of the marker phrase is a real marker and the count must be exact.
            const rawStarts = (source.match(/Start user code/g) ?? []).length;
            const rawEnds = (source.match(/End user code/g) ?? []).length;
            expect(rawStarts).toBe(info.regions.length);
            expect(rawEnds).toBe(info.regions.length);

            // Ordered, non-overlapping: each region starts strictly after the
            // previous one's End marker.
            for (let i = 1; i < info.regions.length; i++) {
                expect(info.regions[i].startLine).toBeGreaterThan(info.regions[i - 1].endLine);
            }
        });
    }

    it("r_cg_macrodriver.h has zero user-code regions but is still recognised as generated", () => {
        const source = readFileSync(join(dir, "r_cg_macrodriver.h"), "utf-8");
        const info = analyseGeneratedFile("r_cg_macrodriver.h", source);
        expect(info.isGenerated).toBe(true);
        expect(info.regions).toEqual([]);
        // With no regions, the whole file is one protected range.
        expect(info.protectedRanges).toEqual([{ from: 1, to: info.totalLines }]);
    });

    it(
        'r_main.c: the real fixture exercises the section-less "Start user code." marker form ' +
            "used inside function bodies (main() and R_MAIN_UserInit()), and both are found",
        () => {
            const source = readFileSync(join(dir, "r_main.c"), "utf-8");
            const info = analyseGeneratedFile("r_main.c", source);
            expect(info.isGenerated).toBe(true);
            expect(info.unbalancedMarkers).toBe(0);
            expect(info.regions.map((r) => r.section)).toEqual([
                "include",
                "pragma",
                "global",
                "unnamed",
                "unnamed",
                "adding",
            ]);
            // Only the two in-function regions carry real code in this fixture.
            const nonEmpty = info.regions.filter((r) => r.content.trim().length > 0);
            expect(nonEmpty).toHaveLength(2);
            expect(nonEmpty.every((r) => r.section === "unnamed")).toBe(true);
            expect(nonEmpty[0].content).toContain("R_TAU0_Channel0_Start();");
            expect(nonEmpty[1].content).toContain("EI();");
        },
    );
});

describe("csplus_check_generated_code and csplus_list_user_code_regions: mode-aware guidance", () => {
    const config = loadConfig();
    const scratchRoot = mkdtempSync(join(tmpdir(), "codegen-guard-mode-"));

    afterAll(() => {
        rmSync(scratchRoot, { recursive: true, force: true });
    });

    const SOURCE = [
        "/* Code Generator for RL78/G13 V2.03.01.03 */",
        "/* Start user code for global. Do not edit comment generated here */",
        "/* End user code. Do not edit comment generated here */",
    ].join("\n");

    /** One throwaway project per mode, each with one generated file and a matching .mtpj. */
    function makeProject(mode: string): { projectPath: string; filePath: string } {
        const dir = join(scratchRoot, mode.replace(/[^a-zA-Z0-9]/g, "_"));
        mkdirSync(dir, { recursive: true });
        const filePath = join(dir, "r_cg_test.c");
        writeFileSync(filePath, SOURCE);
        const projectPath = join(dir, "project.mtpj");
        writeFileSync(
            projectPath,
            `<CubeSuiteProject>&lt;GenerateType Name="GenerateType" Text="${mode}" /&gt;</CubeSuiteProject>`,
        );
        return { projectPath, filePath };
    }

    describe("csplus_check_generated_code", () => {
        const handler = checkGeneratedCode.createHandler(config);

        async function verdictFor(mode: string): Promise<string> {
            const { projectPath } = makeProject(mode);
            const result = await handler({ projectPath });
            expect(result.isError).toBeUndefined();
            return (JSON.parse(textOf(result)) as { verdict: string }).verdict;
        }

        it("Merge: does not tell the caller to avoid the markers", async () => {
            const verdict = await verdictFor("Merge");
            expect(verdict).not.toMatch(/no edit to a generated file is safe/i);
        });

        it(
            "Overwrite: never suggests the Start/End markers as a safe place to write, only a " +
                "separate .c file -- the exact defect this guard exists to avoid (see the fix in " +
                "csplus-check-generated-code.ts)",
            async () => {
                const verdict = await verdictFor("Overwrite");
                expect(verdict).toMatch(/separate \.c file/i);
                expect(verdict).not.toMatch(/start\/end user code block/i);
                expect(verdict).toMatch(/no edit to a generated file is safe/i);
            },
        );

        it("DoNothing and unknown do not carry the Overwrite danger warning", async () => {
            const doNothing = await verdictFor("DoNothing");
            const unknown = await verdictFor("SomeFutureMode");
            expect(doNothing).not.toMatch(/no edit to a generated file is safe/i);
            expect(unknown).not.toMatch(/no edit to a generated file is safe/i);
        });

        it("all four modes produce a distinct fileGenerationControl.summary", async () => {
            const summaries = new Set<string>();
            for (const mode of ["Merge", "Overwrite", "DoNothing", "SomeFutureMode"]) {
                const { projectPath } = makeProject(mode);
                const result = await handler({ projectPath });
                const body = JSON.parse(textOf(result)) as {
                    fileGenerationControl: { summary: string };
                };
                summaries.add(body.fileGenerationControl.summary);
            }
            expect(summaries.size).toBe(4);
        });
    });

    describe("csplus_list_user_code_regions", () => {
        const handler = listUserCodeRegions.createHandler(config);

        async function guidanceFor(mode: string): Promise<string> {
            const { projectPath, filePath } = makeProject(mode);
            const result = await handler({ filePath, projectPath });
            expect(result.isError).toBeUndefined();
            return (JSON.parse(textOf(result)) as { guidance: string }).guidance;
        }

        it("Merge: guidance points at the markers", async () => {
            expect(await guidanceFor("Merge")).toMatch(/Start\/End user code markers/i);
        });

        it(
            "Overwrite: guidance says DO NOT edit the file at all and never tells the caller " +
                "the markers are a safe place to write",
            async () => {
                const guidance = await guidanceFor("Overwrite");
                expect(guidance).toMatch(/DO NOT edit this file at all/i);
                expect(guidance).toMatch(/separate \.c file/i);
                expect(guidance).not.toMatch(/write only between/i);
            },
        );
    });
});
