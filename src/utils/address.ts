import type { DebugSessionManager } from "../core/debug-session.js";

const HEX = /^0x[0-9a-f]+$/i;
const DECIMAL = /^\d+$/;

/**
 * Accept an address as hex ("0xF1000"), decimal ("987136") or a symbol name
 * ("main", "counter"), resolving symbols through the debug session.
 *
 * Symbol lookup needs the debug tool connected, so this must not be called before
 * the session is up.
 */
export async function resolveAddress(session: DebugSessionManager, spec: string): Promise<number> {
    const text = spec.trim();
    if (HEX.test(text)) return Number.parseInt(text.slice(2), 16);
    if (DECIMAL.test(text)) return Number.parseInt(text, 10);
    return session.symbolToAddress(text);
}

/** Format an address the way Renesas tools do. */
export function formatAddress(value: number): string {
    return `0x${value.toString(16).toUpperCase().padStart(8, "0")}`;
}

/**
 * The two RL78 peripheral register windows. Reading either of them over the 61246
 * ReadMemory command does not fail -- it returns a plausible-looking value that is
 * simply not what the register holds. Measured 2026-08-06 against PM2, which
 * R_PORT_Create sets to 0xFF and nothing else in the project touches:
 *
 *     csplus_evaluate_expression "PM2"     -> 255 (0xFF)   correct
 *     csplus_read_memory 0xFFF22           -> 0x00         wrong, no error
 *     csplus_read_memory 0xFF22            -> 0x8F         wrong, no error
 *
 * A wrong answer that looks right is worse than no answer: the first encounter
 * read thirteen registers back as 0x00, the second produced a confident and
 * entirely fictional "the port mode registers disagree with the driver".
 */
const SFR_AREAS = [
    { from: 0xfff00, to: 0xfffff, name: "SFR" },
    { from: 0xf0000, to: 0xf07ff, name: "2nd SFR (extended)" },
] as const;

/**
 * The iodefine.h trap. Peripheral registers are declared as 16-bit __near pointers,
 * so the header shows PM2 as 0xFF22 when the physical address is 0xFFF22 -- the
 * 0xF page is implied. Copying the number straight out of the header lands in the
 * top page of code flash, which on a 64KB part is a real, readable address, so the
 * read succeeds and returns flash contents.
 *
 * Code flash is a legitimate thing to read, so this is a hint on the result rather
 * than a refusal.
 */
const IMPLIED_PAGE_HINT = { from: 0xff00, to: 0xffff, implied: 0xf0000 } as const;

export interface SfrClassification {
    /** Set when the address is inside a peripheral register window. */
    blocked?: { name: string; address: number };
    /** Set when the address looks like an iodefine.h number missing its 0xF page. */
    hint?: string;
}

/** Classify an address against the peripheral register windows. See SFR_AREAS. */
export function classifySfrAddress(address: number): SfrClassification {
    for (const area of SFR_AREAS) {
        if (address >= area.from && address <= area.to) {
            return { blocked: { name: area.name, address } };
        }
    }
    if (address >= IMPLIED_PAGE_HINT.from && address <= IMPLIED_PAGE_HINT.to) {
        const full = address + IMPLIED_PAGE_HINT.implied;
        return {
            hint:
                `${formatAddress(address)} is in code flash, which is readable, so this ` +
                "value is real. But if it came out of iodefine.h it is missing the implied " +
                `0xF page and the register you meant is at ${formatAddress(full)} -- which ` +
                "this tool cannot read either. Use csplus_evaluate_expression with the " +
                "register name.",
        };
    }
    return {};
}

/** The refusal text shared by the read and write paths. */
export function sfrRefusal(area: string, address: number, verb: string): string {
    return (
        `${formatAddress(address)} is in the ${area} area. csplus_read_memory and ` +
        `csplus_write_memory do not address peripheral registers correctly -- they ` +
        `${verb} some other location and report success, so the result would look ` +
        "normal and be wrong.\n\n" +
        'Use csplus_evaluate_expression with the register name instead (e.g. "PM2", ' +
        '"IICCTL00"); the CS+ expression evaluator knows every SFR name and returns a ' +
        "decimal integer. To write one, evaluate an assignment expression.\n\n" +
        "If you are diagnosing this behaviour itself, pass allowSfr: true -- but the " +
        "values will not be the registers."
    );
}

/**
 * Split the hex byte string CS+ returns from ReadMemory into byte values.
 * The reply is a flat sequence of two-character bytes.
 */
export function parseMemoryBytes(reply: string): number[] {
    const clean = reply.replace(/[^0-9a-f]/gi, "");
    const bytes: number[] = [];
    for (let i = 0; i + 1 < clean.length; i += 2) {
        bytes.push(Number.parseInt(clean.slice(i, i + 2), 16));
    }
    return bytes;
}

/** Render bytes as a classic address / hex / ASCII dump. */
export function formatHexDump(address: number, bytes: number[], width = 16): string {
    const lines: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += width) {
        const chunk = bytes.slice(offset, offset + width);
        const hex = chunk.map((b) => b.toString(16).padStart(2, "0")).join(" ");
        const ascii = chunk
            .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "."))
            .join("");
        lines.push(`${formatAddress(address + offset)}  ${hex.padEnd(width * 3 - 1)}  |${ascii}|`);
    }
    return lines.join("\n");
}
