import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as callGraph from "../../../src/tools/analysis/csplus-call-graph.js";

/**
 * A call graph built from the linker's cross reference list rather than from a
 * debugger -- so it needs neither CS+ nor a target, which is what makes it
 * testable here at all.
 *
 * The two failure modes worth pinning are both "the answer looks like a
 * finding but is not one": a map produced without -SHow=Xreference has no
 * cross reference list, and the list covers global symbols only, so a static
 * function is absent rather than unreferenced.
 */

const handler = callGraph.createHandler(loadConfig());
let dir = "";
let projectPath = "";
let mapPath = "";

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

/**
 * A minimal rlink map with both lists, in the real column layout: the symbol
 * list gives address, size and kind, and the cross reference list gives the
 * addresses that reference each global. `_main` references `_worker` from
 * 0x2004 and `_counter` from 0x2008; `_worker` references `_leaf` from 0x2104.
 */
const MAP_WITH_XREF = `*** Symbol List ***

SECTION=.textf
FILE=DefaultBuild\\main.obj
                                  00002000  00002300       300
  _main
                                  00002000       100   func ,g         1
  _worker
                                  00002100       100   func ,g         1
  _leaf
                                  00002200       100   func ,g         1

SECTION=.bss
FILE=DefaultBuild\\main.obj
                                  000fef00  000fef02         2
  _counter
                                  000fef00         2   data ,g         1

*** Cross Reference List ***

No   Unit Name   Global.Symbol   Location External Infomation
---- ----------- --------------- -------- ---------------------
0000 main
     SECTION=.textf
                 _main
                                 00002000
                 _worker
                                 00002100 0000(00002004:.textf)
                 _leaf
                                 00002200 0000(00002104:.textf)
     SECTION=.bss
                 _counter
                                 000fef00 0000(00002008:.textf)
`;

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-callgraph-"));
    projectPath = join(dir, "proj.mtpj");
    writeFileSync(projectPath, "<xml/>", "utf8");
    mkdirSync(join(dir, "DefaultBuild"), { recursive: true });
    mapPath = join(dir, "DefaultBuild", "proj.map");
    writeFileSync(mapPath, MAP_WITH_XREF, "utf8");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("csplus_call_graph", () => {
    it("tells you to build rather than failing obscurely when there is no map", async () => {
        const result = await handler({ projectPath, buildMode: "__no-such-mode__" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/No \.map file found/);
        expect(textOf(result)).toMatch(/csplus_build/);
    });

    it("finds the map from the project and the build mode", async () => {
        const payload = JSON.parse(textOf(await handler({ projectPath })));

        expect(payload).toBeTruthy();
        expect(JSON.stringify(payload)).toMatch(/_worker/);
    });

    it("says the link option is missing when the map has no cross reference list", async () => {
        // Measured trap: change only -SHow and run /bb, and CS+ does not relink.
        // The map on disk is the previous one, and this is what you get -- on a
        // project that just built successfully.
        const bare = join(dir, "bare.map");
        writeFileSync(bare, "*** Symbol List ***\n\n(nothing else)\n", "utf8");

        const result = await handler({ projectPath, mapPath: bare });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Xreference/i);
    });

    it("resolves a reference address back to the function containing it", async () => {
        // 0x2004 lies inside _main (0x2000, 4 bytes reported but the next symbol
        // starts at 0x2100), so the reference to _worker is a call from _main.
        const payload = JSON.parse(textOf(await handler({ projectPath, symbol: "worker" })));

        expect(JSON.stringify(payload)).toMatch(/_main/);
    });

    it("accepts a symbol without the underscore CC-RL adds", async () => {
        const withUnderscore = JSON.parse(
            textOf(await handler({ projectPath, symbol: "_worker" })),
        );
        const without = JSON.parse(textOf(await handler({ projectPath, symbol: "worker" })));

        expect(JSON.stringify(without)).toEqual(JSON.stringify(withUnderscore));
    });

    it("explains a missing symbol as possibly static, not as proof it does not exist", async () => {
        const result = await handler({ projectPath, symbol: "no_such_function" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/static/);
        expect(textOf(result)).toMatch(/globals only/);
    });

    it("omits the data references when includeData is false", async () => {
        const withData = textOf(await handler({ projectPath, symbol: "main", includeData: true }));
        const without = textOf(await handler({ projectPath, symbol: "main", includeData: false }));

        expect(withData).toMatch(/"reads"/);
        expect(without).not.toMatch(/"reads"/);
    });
});
