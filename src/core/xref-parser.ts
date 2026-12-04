/**
 * The linker's cross reference list, turned into a call/reference graph.
 *
 * rlink writes this into the .map file when -SHow=Xreference is on. Format,
 * measured against a 51-unit RL78 project (2026-08-07):
 *
 *     *** Cross Reference List ***
 *
 *     No   Unit Name   Global.Symbol   Location External Infomation
 *     ---- ----------- --------------- -------- ---------------------
 *     0020 function
 *          SECTION=.textf
 *                      _value_time_init
 *                                      00003428 0020(000042f1:.textf)
 *                                               0020(00004642:.textf)
 *                                               0023(00006308:.textf)
 *
 * So: unit 0020 defines _value_time_init at 0x3428, and it is referenced three
 * times -- twice from within unit 0020 itself and once from unit 0023, each at a
 * given address. A symbol with no reference lines is defined and never used.
 *
 * The referencing *address* is turned into a referencing *function* by looking it
 * up in the map's symbol list. That works exactly for C functions, which carry a
 * size; hand-written assembly symbols are emitted with size 0, so those fall back
 * to the nearest preceding symbol and are marked as such rather than presented as
 * certain.
 */

import type { MapSymbol } from "./map-parser.js";

export interface XrefReference {
    /** Unit number as printed, e.g. "0023". */
    unit: string;
    address: number;
    section: string;
}

export interface XrefSymbol {
    name: string;
    unit: string;
    unitName: string;
    section: string;
    address: number;
    references: XrefReference[];
}

export interface CrossReferenceList {
    units: Map<string, string>;
    symbols: XrefSymbol[];
}

const UNIT_LINE = /^(\d{4})\s+(\S+)\s*$/;
const SECTION_LINE = /^\s+SECTION=(\S*)\s*$/;
// A definition line leads with the address; a continuation line leads with a
// reference token. Four hex digits followed by "(" can never match {8} hex, so
// the two cannot be confused.
const DEFINITION_LINE = /^\s+([0-9a-f]{8})(?:\s+(.*))?$/i;
const CONTINUATION_LINE = /^\s+(\d{4}\([0-9a-f]+:[^)]*\).*)$/i;
const NAME_LINE = /^\s{6,}(\S.*?)\s*$/;
const REFERENCE = /(\d{4})\(([0-9a-f]+):([^)]*)\)/gi;

function parseReferences(text: string): XrefReference[] {
    const out: XrefReference[] = [];
    REFERENCE.lastIndex = 0;
    for (;;) {
        const m = REFERENCE.exec(text);
        if (!m) break;
        out.push({ unit: m[1], address: Number.parseInt(m[2], 16), section: m[3] });
    }
    return out;
}

/** Returns an empty list when the map was linked without -SHow=Xreference. */
export function parseCrossReferenceList(text: string): CrossReferenceList {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const start = lines.findIndex((l) => /^\*\*\*\s*Cross Reference List\s*\*\*\*$/.test(l.trim()));
    if (start < 0) return { units: new Map(), symbols: [] };

    const units = new Map<string, string>();
    const symbols: XrefSymbol[] = [];

    let unit = "";
    let unitName = "";
    let section = "";
    let current: XrefSymbol | null = null;

    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (/^\*\*\*/.test(line.trim())) break;
        if (line.trim() === "" || /^-{4}\s/.test(line) || /^No\s+Unit Name/.test(line)) continue;

        const unitMatch = UNIT_LINE.exec(line);
        if (unitMatch) {
            unit = unitMatch[1];
            unitName = unitMatch[2];
            units.set(unit, unitName);
            section = "";
            current = null;
            continue;
        }

        const sectionMatch = SECTION_LINE.exec(line);
        if (sectionMatch) {
            section = sectionMatch[1];
            current = null;
            continue;
        }

        const continuation = CONTINUATION_LINE.exec(line);
        if (continuation) {
            if (current) current.references.push(...parseReferences(continuation[1]));
            continue;
        }

        const definition = DEFINITION_LINE.exec(line);
        if (definition) {
            if (current) {
                current.address = Number.parseInt(definition[1], 16);
                current.references.push(...parseReferences(definition[2] ?? ""));
            }
            continue;
        }

        const name = NAME_LINE.exec(line);
        if (name && unit) {
            current = {
                name: name[1],
                unit,
                unitName,
                section,
                address: Number.NaN,
                references: [],
            };
            symbols.push(current);
        }
    }

    return { units, symbols };
}

/* ------------------------------------------------------------ attribution -- */

export interface SymbolLocator {
    /** The symbol containing an address, or null when nothing plausibly does. */
    at(address: number): { name: string; exact: boolean } | null;
}

/**
 * Resolve an address to the symbol that contains it.
 *
 * "exact" means the address fell inside a symbol's [address, address+size)
 * range. CC-RL gives C functions a size, so those resolve exactly. Assembly
 * symbols come through with size 0, where the best available answer is the
 * nearest preceding symbol in the same section -- correct in practice, but it is
 * an inference and is reported as one.
 */
export function buildSymbolLocator(symbols: MapSymbol[]): SymbolLocator {
    const sorted = symbols
        .filter((s) => Number.isFinite(s.address))
        .slice()
        .sort((a, b) => a.address - b.address);

    return {
        at(address: number) {
            let candidate: MapSymbol | null = null;
            for (const symbol of sorted) {
                if (symbol.address > address) break;
                if (symbol.size > 0 && address < symbol.address + symbol.size) {
                    return { name: symbol.name, exact: true };
                }
                if (symbol.size === 0) candidate = symbol;
                else if (symbol.address + symbol.size <= address) {
                    // Past the end of a sized symbol: it is no longer a candidate,
                    // but a zero-sized one before it still might be.
                }
            }
            return candidate ? { name: candidate.name, exact: false } : null;
        },
    };
}

/* -------------------------------------------------------------- the graph -- */

export interface CallGraphEdge {
    from: string;
    to: string;
    /** rlink's INFO column for the target: "func" is a call, "data" a variable. */
    kind: string;
    /** How many distinct reference sites produced this edge. */
    count: number;
    /** False when any site was attributed by nearest-preceding-symbol. */
    exact: boolean;
}

export interface CallGraphNode {
    name: string;
    unit: string;
    section: string;
    address: number;
    kind: string;
    /** Referenced symbols whose INFO column says "func". */
    calls: string[];
    /** Referenced symbols that are not functions -- globals this one touches. */
    reads: string[];
    calledBy: string[];
    referenceCount: number;
}

export interface CallGraph {
    nodes: CallGraphNode[];
    edges: CallGraphEdge[];
    /** Defined globals with no reference anywhere in the image. */
    unreferenced: Array<{ name: string; unit: string; section: string }>;
    /** References whose site could not be attributed to any symbol. */
    unattributedReferences: number;
}

export function buildCallGraph(xref: CrossReferenceList, symbols: MapSymbol[]): CallGraph {
    const locator = buildSymbolLocator(symbols);
    const kinds = new Map(symbols.map((s) => [s.name, s.kind]));
    const edges = new Map<string, CallGraphEdge>();
    const nodes = new Map<string, CallGraphNode>();
    const unreferenced: CallGraph["unreferenced"] = [];
    let unattributedReferences = 0;

    for (const symbol of xref.symbols) {
        nodes.set(symbol.name, {
            name: symbol.name,
            unit: symbol.unitName,
            section: symbol.section,
            address: symbol.address,
            kind: kinds.get(symbol.name) ?? "unknown",
            calls: [],
            reads: [],
            calledBy: [],
            referenceCount: symbol.references.length,
        });
        if (symbol.references.length === 0) {
            unreferenced.push({
                name: symbol.name,
                unit: symbol.unitName,
                section: symbol.section,
            });
        }
    }

    for (const symbol of xref.symbols) {
        for (const reference of symbol.references) {
            const site = locator.at(reference.address);
            if (!site) {
                unattributedReferences++;
                continue;
            }
            // A function referencing itself (a loop back-edge, or its own address
            // taken) is noise in a call graph, not a call.
            if (site.name === symbol.name) continue;

            const key = `${site.name}\u0000${symbol.name}`;
            const existing = edges.get(key);
            if (existing) {
                existing.count++;
                existing.exact &&= site.exact;
            } else {
                edges.set(key, {
                    from: site.name,
                    to: symbol.name,
                    kind: kinds.get(symbol.name) ?? "unknown",
                    count: 1,
                    exact: site.exact,
                });
            }
        }
    }

    for (const edge of edges.values()) {
        let from = nodes.get(edge.from);
        if (!from) {
            // The referencing site is a symbol the cross reference list never
            // defines (a library or linker-generated one). Keep it as a node so
            // the edge is not left dangling.
            from = {
                name: edge.from,
                unit: "(not in cross reference list)",
                section: "",
                address: Number.NaN,
                kind: kinds.get(edge.from) ?? "unknown",
                calls: [],
                reads: [],
                calledBy: [],
                referenceCount: 0,
            };
            nodes.set(edge.from, from);
        }
        const bucket = edge.kind === "func" ? from.calls : from.reads;
        if (!bucket.includes(edge.to)) bucket.push(edge.to);

        const to = nodes.get(edge.to);
        if (to && !to.calledBy.includes(edge.from)) to.calledBy.push(edge.from);
    }

    return {
        nodes: [...nodes.values()],
        edges: [...edges.values()],
        unreferenced,
        unattributedReferences,
    };
}
