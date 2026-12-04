import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { parseMapFile } from "../../core/map-parser.js";
import {
    buildCallGraph,
    type CallGraphNode,
    parseCrossReferenceList,
} from "../../core/xref-parser.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { formatAddress } from "../../utils/address.js";

/**
 * How to make the linker emit the data this tool reads. The rebuild matters:
 * measured 2026-08-07, changing only a link option and running an incremental
 * build does not re-link, so the map on disk stays the old one and the tool
 * reports "no cross reference list" on a project that was just built.
 */
const ENABLE_HINT =
    "This map has no cross reference list, so there is nothing to build a graph from. " +
    "Add -SHow=SYmbol,Reference,Xreference,Total_size to the project's \"Other additional " +
    'options" for the linker (csplus_modify_build_settings, linkAdditionalOptions), then ' +
    "REBUILD -- an incremental build will not re-link after a link-option change, and you " +
    "would be reading the previous map.";

export const definition: ToolDefinition = {
    name: "csplus_call_graph",
    description:
        "Build a call and reference graph from the linker map's cross reference list: which " +
        "functions call which, which globals each function touches, what is never referenced " +
        "at all, and the most-called functions. Reads the .map directly, so it needs neither " +
        "CS+ nor the target. Requires the project to have been linked with -SHow=Xreference.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        buildMode: z
            .string()
            .optional()
            .describe('Build mode whose map to read. Defaults to "DefaultBuild".'),
        mapPath: z
            .string()
            .optional()
            .describe("Read this .map file instead of locating one from the project."),
        symbol: z
            .string()
            .optional()
            .describe(
                "Focus on one symbol and report its callers and callees instead of the whole " +
                    'graph. The leading underscore is optional ("main" finds "_main").',
            ),
        depth: z
            .number()
            .int()
            .positive()
            .max(5)
            .optional()
            .default(1)
            .describe("With symbol: how many levels of callers and callees to walk."),
        includeData: z
            .boolean()
            .optional()
            .default(true)
            .describe("Include non-function symbols (the globals each function touches)."),
        topN: z
            .number()
            .int()
            .positive()
            .max(200)
            .optional()
            .default(15)
            .describe("How many entries to list in each summary."),
    },
    category: "analysis",
    annotations: {
        title: "CS+ Call Graph",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

function findMapFile(projectPath: string, buildMode: string): string | null {
    const dir = join(dirname(projectPath), buildMode);
    if (!existsSync(dir)) return null;
    try {
        const maps = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".map"));
        return maps.length > 0 ? join(dir, maps[0]) : null;
    } catch {
        return null;
    }
}

/** CC-RL prefixes C identifiers with an underscore; accept either spelling. */
function findNode(nodes: CallGraphNode[], wanted: string): CallGraphNode | undefined {
    return (
        nodes.find((n) => n.name === wanted) ??
        nodes.find((n) => n.name === `_${wanted}`) ??
        nodes.find((n) => n.name.replace(/^_/, "") === wanted.replace(/^_/, ""))
    );
}

function walk(
    byName: Map<string, CallGraphNode>,
    start: CallGraphNode,
    depth: number,
    direction: "calls" | "calledBy",
): Array<{ name: string; level: number }> {
    const seen = new Set([start.name]);
    const out: Array<{ name: string; level: number }> = [];
    let frontier = [start];
    for (let level = 1; level <= depth; level++) {
        const next: CallGraphNode[] = [];
        for (const node of frontier) {
            for (const name of node[direction]) {
                if (seen.has(name)) continue;
                seen.add(name);
                out.push({ name, level });
                const resolved = byName.get(name);
                if (resolved) next.push(resolved);
            }
        }
        if (next.length === 0) break;
        frontier = next;
    }
    return out;
}

export function createHandler(_config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const projectPath = args.projectPath as string;
        const buildMode = (args.buildMode as string | undefined) ?? "DefaultBuild";
        const topN = (args.topN as number | undefined) ?? 15;
        const includeData = args.includeData !== false;

        const mapPath = (args.mapPath as string | undefined) ?? findMapFile(projectPath, buildMode);
        if (!mapPath || !existsSync(mapPath)) {
            return errorResult(
                `No .map file found for build mode "${buildMode}". Build the project first ` +
                    "(csplus_build), or pass mapPath explicitly.",
            );
        }

        let text: string;
        try {
            text = readFileSync(mapPath, "utf-8");
        } catch (err) {
            return errorResult(
                `Could not read ${mapPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }

        const xref = parseCrossReferenceList(text);
        if (xref.symbols.length === 0) return errorResult(`${mapPath}\n\n${ENABLE_HINT}`);

        const map = parseMapFile(text);
        const graph = buildCallGraph(xref, map.symbols);
        const byName = new Map(graph.nodes.map((n) => [n.name, n]));
        const functions = graph.nodes.filter((n) => n.kind === "func");

        const shape = (node: CallGraphNode) => ({
            name: node.name,
            unit: node.unit,
            section: node.section,
            address: Number.isFinite(node.address) ? formatAddress(node.address) : null,
            kind: node.kind,
            calls: node.calls,
            ...(includeData ? { reads: node.reads } : {}),
            calledBy: node.calledBy,
        });

        const wanted = args.symbol as string | undefined;
        if (wanted) {
            const node = findNode(graph.nodes, wanted);
            if (!node) {
                return errorResult(
                    `No symbol "${wanted}" in the cross reference list of ${mapPath}. It may be ` +
                        "static (the list covers globals only), or spelled differently -- CC-RL " +
                        "prefixes C identifiers with an underscore.",
                );
            }
            const depth = (args.depth as number | undefined) ?? 1;
            return jsonResult({
                mapFile: mapPath,
                symbol: shape(node),
                callers: walk(byName, node, depth, "calledBy"),
                callees: walk(byName, node, depth, "calls"),
                depth,
                // A global with no reference is either dead or reached some way the
                // linker cannot see, which is worth saying rather than implying.
                ...(node.referenceCount === 0
                    ? {
                          note:
                              "Nothing in the image references this symbol. It is either unused, " +
                              "or reached only through a vector table or a function pointer, " +
                              "neither of which appears in the cross reference list.",
                      }
                    : {}),
            });
        }

        const unreferencedFunctions = graph.unreferenced.filter(
            (u) => byName.get(u.name)?.kind === "func",
        );

        return jsonResult({
            mapFile: mapPath,
            units: xref.units.size,
            symbolCount: graph.nodes.length,
            functionCount: functions.length,
            edgeCount: graph.edges.length,
            mostCalled: functions
                .slice()
                .sort((a, b) => b.calledBy.length - a.calledBy.length)
                .slice(0, topN)
                .map((n) => ({ name: n.name, unit: n.unit, callers: n.calledBy.length })),
            largestFanOut: functions
                .slice()
                .sort((a, b) => b.calls.length - a.calls.length)
                .slice(0, topN)
                .map((n) => ({ name: n.name, unit: n.unit, calls: n.calls.length })),
            unreferencedFunctions: unreferencedFunctions.slice(0, topN),
            unreferencedFunctionCount: unreferencedFunctions.length,
            unreferencedSymbolCount: graph.unreferenced.length,
            // Assembly symbols are emitted with size 0, so a reference inside one
            // is attributed to the nearest preceding symbol rather than proven.
            inexactEdges: graph.edges.filter((e) => !e.exact).length,
            unattributedReferences: graph.unattributedReferences,
            note:
                "The cross reference list covers global symbols only: static functions and " +
                "file-scope variables do not appear, and calls made through function pointers " +
                "or vector tables are invisible to it. An unreferenced entry is a candidate for " +
                "dead code, not proof of it -- interrupt handlers reached through the vector " +
                "table always look unreferenced.",
        });
    };
}
