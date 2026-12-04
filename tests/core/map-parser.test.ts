import { describe, expect, it } from "vitest";
import { parseMapFile, summariseUsage } from "../../src/core/map-parser.js";

/** Shaped like a real rlink map (captured from a real rlink build). */
const MAP = `Renesas Optimizing Linker (W3.08.00 )             04-Aug-2026 17:50:05

*** Options ***

-subcommand=DefaultBuild\\min.clnk
-ocdbg=85
-end

*** Error information ***

W0561520:"user option byte" in ".option_byte" created by device file

*** Mapping List ***

SECTION                            START      END         SIZE   ALIGN
.text
                                  000000d8  0000014a        73   1
.option_byte
                                  000000c0  000000c3         4   1
.dataR
                                  000fef00  000fef0d         e   2

*** Total Section Size ***

RAMDATA SECTION:  0000000e Byte(s)
ROMDATA SECTION:  0000022a Byte(s)
PROGRAM SECTION:  000000da Byte(s)

*** Symbol List ***

SECTION=.text
FILE=DefaultBuild\\cstart.obj
                                  000000d8  0000014a        73
  _start
                                  000000d8         0   none ,g         *
FILE=DefaultBuild\\main.obj
                                  0000014c  0000016d        22
  _main
                                  0000014c        22   func ,g         *
  _counter
                                  000fef00         4   data ,g         *
  __RAM_ADDR_START
                                  000fef00         0   none ,g         *
  __RAM_ADDR_END
                                  000ffee0         0   none ,g         *

*** Unfilled Areas ***

AREA                                START    END
`;

describe("parseMapFile", () => {
    const map = parseMapFile(MAP);

    it("reads the linker header", () => {
        expect(map.linkerVersion).toBe("W3.08.00");
        expect(map.builtAt).toBe("04-Aug-2026 17:50:05");
    });

    it("collects the options block", () => {
        expect(map.options).toContain("-ocdbg=85");
    });

    it("keeps a diagnostic's embedded quotes intact", () => {
        expect(map.diagnostics).toEqual([
            {
                code: "W0561520",
                message: '"user option byte" in ".option_byte" created by device file',
            },
        ]);
    });

    it("pairs each section name with the values on the following line", () => {
        expect(map.sections).toEqual([
            { name: ".text", start: 0xd8, end: 0x14a, size: 0x73, align: 1 },
            { name: ".option_byte", start: 0xc0, end: 0xc3, size: 4, align: 1 },
            { name: ".dataR", start: 0xfef00, end: 0xfef0d, size: 0xe, align: 2 },
        ]);
    });

    it("reads the size totals as hex", () => {
        expect(map.totals).toEqual({
            ramDataBytes: 0xe,
            romDataBytes: 0x22a,
            programBytes: 0xda,
        });
    });

    it("attributes symbols to their section and object file", () => {
        const main = map.symbols.find((s) => s.name === "_main");
        expect(main).toMatchObject({
            address: 0x14c,
            size: 0x22,
            kind: "func",
            section: ".text",
            file: "DefaultBuild\\main.obj",
        });
    });

    it("does not mistake a file extent line for a symbol", () => {
        // "000000d8  0000014a  73" is cstart.obj's extent, not a symbol.
        expect(map.symbols.some((s) => s.size === 0x73)).toBe(false);
        expect(map.contributions).toContainEqual({
            file: "DefaultBuild\\cstart.obj",
            section: ".text",
            start: 0xd8,
            end: 0x14a,
            size: 0x73,
        });
    });

    it("picks up the linker-generated RAM bounds", () => {
        expect(map.ramRange).toEqual({ start: 0xfef00, end: 0xffee0 });
    });
});

describe("summariseUsage", () => {
    const map = parseMapFile(MAP);
    const usage = summariseUsage(map);

    it("splits ROM from RAM at the RAM base address", () => {
        // .text (0x73) + .option_byte (4) are below the RAM base; .dataR is above.
        expect(usage.romBytes).toBe(0x73 + 4);
        expect(usage.ramBytes).toBe(0xe);
    });

    it("ranks sections and symbols by size", () => {
        expect(usage.largestSections[0].name).toBe(".text");
        expect(usage.largestSymbols[0].name).toBe("_main");
    });

    it("totals each object file's contribution", () => {
        expect(usage.byFile[0]).toEqual({ file: "DefaultBuild\\cstart.obj", bytes: 0x73 });
    });
});
