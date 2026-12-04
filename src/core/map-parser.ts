/**
 * Parser for the Renesas Optimizing Linker (rlink) map file.
 *
 * The layout is a sequence of `*** Title ***` blocks. Section and symbol entries
 * put the name on one line and its addresses on the next, so parsing is stateful
 * rather than line-by-line.
 */

/** `.text` then `                    000000d8  0000014a        73   1` */
const SECTION_VALUES = /^\s+([0-9a-f]{8})\s+([0-9a-f]{8})\s+([0-9a-f]+)(?:\s+(\d+))?\s*$/i;
/** `  _main` then `                    0000014c        22   func ,g         *` */
const SYMBOL_VALUES = /^\s+([0-9a-f]{8})\s+([0-9a-f]+)\s+(\S+)\s*,?(\S*)/i;
const NAME_LINE = /^(\S.*?)\s*$/;
const INDENTED_NAME = /^\s{2}(\S.*?)\s*$/;
const BLOCK_TITLE = /^\*\*\*\s*(.+?)\s*\*\*\*$/;
const TOTAL_LINE = /^(RAMDATA|ROMDATA|PROGRAM) SECTION:\s*([0-9a-f]+)\s*Byte/i;
const DIAGNOSTIC = /^([EWM]\d{7}):(.*)$/;
const HEADER = /^Renesas Optimizing Linker\s*\((.+?)\s*\)\s+(.*)$/;

export interface MapSection {
    name: string;
    start: number;
    end: number;
    size: number;
    align?: number;
}

export interface MapSymbol {
    name: string;
    address: number;
    size: number;
    /** rlink's INFO column: "func", "none", "data", ... */
    kind: string;
    section: string;
    file: string;
}

export interface MapFileContribution {
    file: string;
    section: string;
    start: number;
    end: number;
    size: number;
}

export interface MapTotals {
    /** Initialised data living in RAM. */
    ramDataBytes: number | null;
    /** Constants and initialisers held in ROM. */
    romDataBytes: number | null;
    /** Code. */
    programBytes: number | null;
}

export interface MapFile {
    linkerVersion: string | null;
    builtAt: string | null;
    options: string[];
    diagnostics: Array<{ code: string; message: string }>;
    sections: MapSection[];
    totals: MapTotals;
    symbols: MapSymbol[];
    contributions: MapFileContribution[];
    /** From the linker-generated __RAM_ADDR_START / __RAM_ADDR_END symbols. */
    ramRange: { start: number; end: number } | null;
    stackRange: { start: number; end: number } | null;
}

const hex = (s: string) => Number.parseInt(s, 16);

export function parseMapFile(text: string): MapFile {
    const lines = text.replace(/\r\n/g, "\n").split("\n");

    const options: string[] = [];
    const diagnostics: Array<{ code: string; message: string }> = [];
    const sections: MapSection[] = [];
    const symbols: MapSymbol[] = [];
    const contributions: MapFileContribution[] = [];
    const totals: MapTotals = { ramDataBytes: null, romDataBytes: null, programBytes: null };

    let linkerVersion: string | null = null;
    let builtAt: string | null = null;
    let block = "";
    // Names arrive one line before their values, so the last name is carried forward.
    let pendingName: string | null = null;
    let currentSection = "";
    let currentFile = "";

    for (const raw of lines) {
        const line = raw.replace(/\s+$/, "");
        if (line === "") continue;

        const header = HEADER.exec(line);
        if (header) {
            linkerVersion = header[1];
            builtAt = header[2].trim();
            continue;
        }

        const title = BLOCK_TITLE.exec(line.trim());
        if (title) {
            block = title[1];
            pendingName = null;
            currentSection = "";
            currentFile = "";
            continue;
        }

        switch (block) {
            case "Options":
                if (line.startsWith("-")) options.push(line.trim());
                continue;

            case "Error information": {
                const d = DIAGNOSTIC.exec(line.trim());
                // Kept verbatim: the message embeds quoted names of its own.
                if (d) diagnostics.push({ code: d[1], message: d[2].trim() });
                continue;
            }

            case "Mapping List": {
                const values = SECTION_VALUES.exec(line);
                if (values && pendingName) {
                    sections.push({
                        name: pendingName,
                        start: hex(values[1]),
                        end: hex(values[2]),
                        size: hex(values[3]),
                        align: values[4] ? Number(values[4]) : undefined,
                    });
                    pendingName = null;
                    continue;
                }
                if (/^SECTION\s+START/.test(line)) continue;
                const name = NAME_LINE.exec(line);
                if (name) pendingName = name[1];
                continue;
            }

            case "Total Section Size": {
                const t = TOTAL_LINE.exec(line.trim());
                if (t) {
                    const bytes = hex(t[2]);
                    if (t[1].toUpperCase() === "RAMDATA") totals.ramDataBytes = bytes;
                    else if (t[1].toUpperCase() === "ROMDATA") totals.romDataBytes = bytes;
                    else totals.programBytes = bytes;
                }
                continue;
            }

            case "Symbol List": {
                if (line.startsWith("SECTION=")) {
                    currentSection = line.slice("SECTION=".length).trim();
                    currentFile = "";
                    pendingName = null;
                    continue;
                }
                if (line.startsWith("FILE=")) {
                    currentFile = line
                        .slice("FILE=".length)
                        .trim()
                        .split(/\s{2,}/)[0];
                    pendingName = null;
                    continue;
                }
                if (/^\s+SYMBOL\s+ADDR/.test(line)) continue;

                // Order matters. A file extent is "start end size" and nothing else,
                // while a symbol line is "addr size kind ..." with a trailing word.
                // Testing the symbol pattern first would misread an extent as a symbol.
                const extent = SECTION_VALUES.exec(line);
                if (extent) {
                    contributions.push({
                        file: currentFile,
                        section: currentSection,
                        start: hex(extent[1]),
                        end: hex(extent[2]),
                        size: hex(extent[3]),
                    });
                    pendingName = null;
                    continue;
                }

                const values = SYMBOL_VALUES.exec(line);
                if (values) {
                    if (pendingName) {
                        symbols.push({
                            name: pendingName,
                            address: hex(values[1]),
                            size: hex(values[2]),
                            kind: values[3],
                            section: currentSection,
                            file: currentFile,
                        });
                        pendingName = null;
                    }
                    continue;
                }

                const named = INDENTED_NAME.exec(line);
                if (named) pendingName = named[1];
                continue;
            }

            default:
                continue;
        }
    }

    const bySymbol = (name: string) => symbols.find((s) => s.name === name)?.address ?? null;
    const ramStart = bySymbol("__RAM_ADDR_START");
    const ramEnd = bySymbol("__RAM_ADDR_END");
    const stackStart = bySymbol("__STACK_ADDR_START");
    const stackEnd = bySymbol("__STACK_ADDR_END");

    return {
        linkerVersion,
        builtAt,
        options,
        diagnostics,
        sections,
        totals,
        symbols,
        contributions,
        ramRange: ramStart !== null && ramEnd !== null ? { start: ramStart, end: ramEnd } : null,
        stackRange:
            stackStart !== null && stackEnd !== null ? { start: stackStart, end: stackEnd } : null,
    };
}

/** RL78 splits the address space; anything below the RAM base is flash. */
export function summariseUsage(map: MapFile): {
    romBytes: number;
    ramBytes: number;
    largestSections: MapSection[];
    largestSymbols: MapSymbol[];
    byFile: Array<{ file: string; bytes: number }>;
} {
    const ramBase = map.ramRange?.start ?? 0xf0000;

    let romBytes = 0;
    let ramBytes = 0;
    for (const s of map.sections) {
        if (s.size === 0) continue;
        if (s.start >= ramBase) ramBytes += s.size;
        else romBytes += s.size;
    }

    const byFileMap = new Map<string, number>();
    for (const c of map.contributions) {
        if (!c.file) continue;
        byFileMap.set(c.file, (byFileMap.get(c.file) ?? 0) + c.size);
    }

    return {
        romBytes,
        ramBytes,
        largestSections: [...map.sections].sort((a, b) => b.size - a.size).slice(0, 10),
        largestSymbols: [...map.symbols]
            .filter((s) => s.size > 0)
            .sort((a, b) => b.size - a.size)
            .slice(0, 15),
        byFile: [...byFileMap.entries()]
            .map(([file, bytes]) => ({ file, bytes }))
            .sort((a, b) => b.bytes - a.bytes),
    };
}
