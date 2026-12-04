import { describe, expect, it } from "vitest";
import type { MapSymbol } from "../../src/core/map-parser.js";
import {
    buildCallGraph,
    buildSymbolLocator,
    parseCrossReferenceList,
} from "../../src/core/xref-parser.js";

/**
 * Trimmed from a real rlink map linked with -SHow=SYmbol,Reference,Xreference
 * (the reference project, 51 units, 2026-08-07). The column positions are rlink's, unchanged.
 */
const MAP = `*** Symbol List ***

SECTION=.text
FILE=DefaultBuild\\cstart.obj
                                  000000d8  0000014a        73
  _start
                                  000000d8         0   none ,g         0

SECTION=.textf
FILE=DefaultBuild\\function.obj
                                  00003428  00004700      12d8
  _value_time_init
                                  00003428         b   func ,g         3
  _change_para_set_item
                                  0000463a        60   func ,g         1

FILE=DefaultBuild\\measure_task.obj
                                  00006200  00006400       200
  _measure_task
                                  000062c0        f0   func ,g         1

SECTION=.dataR
FILE=DefaultBuild\\ram.obj
                                  000ff056  000ff057         2
  _para_label_count
                                  000ff056         1   data ,g         2

*** Cross Reference List ***

No   Unit Name   Global.Symbol   Location External Infomation
---- ----------- --------------- -------- ---------------------
0001 cstart
     SECTION=.text
                 _start
                                 000000d8
     SECTION=.textf
0020 function
     SECTION=.textf
                 _value_time_init
                                 00003428 0020(00004642:.textf)
                                          0023(00006308:.textf)
                 _change_para_set_item
                                 0000463a 0023(000062c7:.textf)
     SECTION=.dataR
0023 measure_task
     SECTION=.textf
                 _measure_task
                                 000062c0
0030 ram
     SECTION=.dataR
                 _para_label_count
                                 000ff056 0020(00004650:.textf)
                                          0023(00006320:.textf)
`;

const SYMBOLS: MapSymbol[] = [
    { name: "_start", address: 0xd8, size: 0, kind: "none", section: ".text", file: "cstart.obj" },
    {
        name: "_value_time_init",
        address: 0x3428,
        size: 0x0b,
        kind: "func",
        section: ".textf",
        file: "function.obj",
    },
    {
        name: "_change_para_set_item",
        address: 0x463a,
        size: 0x60,
        kind: "func",
        section: ".textf",
        file: "function.obj",
    },
    {
        name: "_measure_task",
        address: 0x62c0,
        size: 0xf0,
        kind: "func",
        section: ".textf",
        file: "measure_task.obj",
    },
    {
        name: "_para_label_count",
        address: 0xff056,
        size: 1,
        kind: "data",
        section: ".dataR",
        file: "ram.obj",
    },
];

describe("parseCrossReferenceList", () => {
    it("returns nothing when the map was linked without -SHow=Xreference", () => {
        const result = parseCrossReferenceList("*** Symbol List ***\n\nSECTION=.text\n");
        expect(result.symbols).toHaveLength(0);
        expect(result.units.size).toBe(0);
    });

    it("reads units, sections, definitions and references", () => {
        const { units, symbols } = parseCrossReferenceList(MAP);
        expect(units.get("0020")).toBe("function");
        expect(units.get("0023")).toBe("measure_task");

        const vti = symbols.find((s) => s.name === "_value_time_init");
        expect(vti).toMatchObject({ unit: "0020", unitName: "function", section: ".textf" });
        expect(vti?.address).toBe(0x3428);
        expect(vti?.references).toEqual([
            { unit: "0020", address: 0x4642, section: ".textf" },
            { unit: "0023", address: 0x6308, section: ".textf" },
        ]);
    });

    it("records a symbol with no reference lines as having none", () => {
        const { symbols } = parseCrossReferenceList(MAP);
        expect(symbols.find((s) => s.name === "_start")?.references).toEqual([]);
        expect(symbols.find((s) => s.name === "_measure_task")?.references).toEqual([]);
    });
});

describe("buildSymbolLocator", () => {
    const locator = buildSymbolLocator(SYMBOLS);

    it("resolves an address inside a sized symbol exactly", () => {
        expect(locator.at(0x4642)).toEqual({ name: "_change_para_set_item", exact: true });
    });

    it("falls back to the nearest preceding zero-sized symbol, and says so", () => {
        // Assembly symbols come through with size 0, so containment cannot be proven.
        expect(locator.at(0x100)).toEqual({ name: "_start", exact: false });
    });

    it("returns null below every symbol", () => {
        expect(locator.at(0x10)).toBeNull();
    });
});

describe("buildCallGraph", () => {
    const graph = buildCallGraph(parseCrossReferenceList(MAP), SYMBOLS);
    const node = (name: string) => graph.nodes.find((n) => n.name === name);

    it("attributes a reference to the function it sits inside", () => {
        // 0x62c7 is inside _measure_task (0x62c0 + 0xf0).
        expect(node("_change_para_set_item")?.calledBy).toEqual(["_measure_task"]);
    });

    it("separates calls from data references", () => {
        const caller = node("_change_para_set_item");
        expect(caller?.calls).toEqual(["_value_time_init"]);
        expect(caller?.reads).toEqual(["_para_label_count"]);
    });

    it("does not turn a self-reference into an edge", () => {
        // _value_time_init is referenced at 0x4642, inside _change_para_set_item,
        // not inside itself -- but _measure_task references itself nowhere, and
        // no node may list itself either way.
        for (const n of graph.nodes) {
            expect(n.calls).not.toContain(n.name);
            expect(n.calledBy).not.toContain(n.name);
        }
    });

    it("lists defined-but-never-referenced symbols", () => {
        expect(graph.unreferenced.map((u) => u.name).sort()).toEqual(["_measure_task", "_start"]);
    });

    it("attributes every reference in this map", () => {
        expect(graph.unattributedReferences).toBe(0);
    });

    it("carries the linker's INFO kind onto the node", () => {
        expect(node("_para_label_count")?.kind).toBe("data");
        expect(node("_measure_task")?.kind).toBe("func");
    });
});
