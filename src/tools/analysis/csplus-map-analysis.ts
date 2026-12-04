import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { parseMapFile, summariseUsage } from "../../core/map-parser.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { formatAddress } from "../../utils/address.js";

export const definition: ToolDefinition = {
    name: "csplus_map_analysis",
    description:
        "Analyse the linker map of a built CS+ project: ROM and RAM usage, the largest " +
        "sections and symbols, and how much each object file contributes. Reads the .map file " +
        "directly, so it needs neither CS+ nor the target.",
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
        topN: z
            .number()
            .int()
            .positive()
            .max(100)
            .optional()
            .default(10)
            .describe("How many of the largest sections, symbols and files to list."),
    },
    category: "analysis",
    annotations: {
        title: "CS+ Map Analysis",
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

export function createHandler(_config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const projectPath = args.projectPath as string;
        const buildMode = (args.buildMode as string | undefined) ?? "DefaultBuild";
        const topN = (args.topN as number | undefined) ?? 10;

        const mapPath = (args.mapPath as string | undefined) ?? findMapFile(projectPath, buildMode);
        if (!mapPath || !existsSync(mapPath)) {
            return errorResult(
                `No .map file found for build mode "${buildMode}". Build the project first ` +
                    "(csplus_build), or pass mapPath explicitly.",
            );
        }

        let map: ReturnType<typeof parseMapFile>;
        try {
            map = parseMapFile(readFileSync(mapPath, "utf-8"));
        } catch (err) {
            return errorResult(
                `Could not parse ${mapPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }

        if (map.sections.length === 0) {
            return errorResult(
                `${mapPath} contains no section list. The link may have failed, or the ` +
                    "linker's -SHow option may exclude it.",
            );
        }

        const usage = summariseUsage(map);

        return jsonResult({
            mapFile: mapPath,
            linkerVersion: map.linkerVersion,
            builtAt: map.builtAt,
            usage: {
                romBytes: usage.romBytes,
                ramBytes: usage.ramBytes,
                // rlink's own tally, which splits differently from the address-range view.
                programBytes: map.totals.programBytes,
                romDataBytes: map.totals.romDataBytes,
                ramDataBytes: map.totals.ramDataBytes,
            },
            ramRange: map.ramRange
                ? {
                      start: formatAddress(map.ramRange.start),
                      end: formatAddress(map.ramRange.end),
                      bytes: map.ramRange.end - map.ramRange.start,
                  }
                : null,
            stackRange: map.stackRange
                ? {
                      start: formatAddress(map.stackRange.start),
                      end: formatAddress(map.stackRange.end),
                  }
                : null,
            largestSections: usage.largestSections.slice(0, topN).map((s) => ({
                name: s.name,
                start: formatAddress(s.start),
                bytes: s.size,
            })),
            largestSymbols: usage.largestSymbols.slice(0, topN).map((s) => ({
                name: s.name,
                address: formatAddress(s.address),
                bytes: s.size,
                kind: s.kind,
                file: basename(s.file || ""),
            })),
            byFile: usage.byFile.slice(0, topN).map((f) => ({
                file: basename(f.file),
                bytes: f.bytes,
            })),
            symbolCount: map.symbols.length,
            sectionCount: map.sections.length,
            linkerDiagnostics: map.diagnostics,
            // A map produced without -SHow=SYmbol,Total_size has sections but no
            // symbols or totals; say so rather than reporting empty lists as fact.
            ...(map.symbols.length === 0
                ? {
                      note:
                          "This map has no symbol list, so per-symbol and per-file figures are " +
                          "unavailable. Enable it in the project's linker options " +
                          "(-SHow=SYmbol,Total_size) and rebuild.",
                  }
                : {}),
        });
    };
}
