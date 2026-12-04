/**
 * Surgical writer for the Code Generator payload inside a `.mtpj`.
 *
 * HOW THE PAYLOAD IS STORED
 *
 *   The whole Code Generator state lives as text inside one element of the
 *   project XML, with only `<` and `>` escaped:
 *
 *       &lt;setting name="Output_value" value="0" /&gt;
 *
 *   Attribute quotes are NOT escaped, because quotes need no escaping in XML
 *   character data. So the payload is "half-escaped", and any writer that
 *   unescapes it, edits a DOM, and re-serialises will differ from CS+'s own
 *   output in whitespace, attribute order, and self-closing style -- across a
 *   ~99 KB DIR block that nobody reviewed.
 *
 * WHY THIS EDITS RAW TEXT
 *
 *   Every function here patches the exact byte range of one attribute value and
 *   touches nothing else. What CS+ wrote stays exactly as CS+ wrote it, CRLFs
 *   included, so a diff of a modified project shows only the settings that
 *   actually changed. That is also the only way to review such a change.
 *
 * Regenerating afterwards is what makes the sources agree with the settings
 * again -- see `csplus_generate_code`.
 */

/** The escaped payload, rooted at the device family tag, e.g. `&lt;RL78G13&gt;`. */
const ESCAPED_ROOT = /&lt;([A-Za-z][A-Za-z0-9_]*)&gt;\s*&lt;VAR&gt;[\s\S]*?&lt;\/\1&gt;/;

/** One escaped tag: `&lt;` ... first following `&gt;`. */
const TAG = /&lt;((?:(?!&gt;)[\s\S])*?)&gt;/g;

/** `NAME`, `/NAME`, plus the attribute text and any trailing `/`. */
const TAG_PARTS = /^(\/?)\s*([A-Za-z][\w.-]*)([\s\S]*?)(\/?)\s*$/;

const ATTR = /([A-Za-z][\w.-]*)="([^"]*)"/g;

export class PeripheralWriteError extends Error {}

export interface SettingLocation {
    /**
     * Element path relative to the SETTING block, e.g. ["PORT","PortP6","P63"].
     * The device root and the block name are stripped: they are the same for
     * every entry and would only make paths longer to type.
     */
    path: string[];
    name: string;
    value: string;
    /** Byte range of the value attribute's contents in the original project text. */
    valueStart: number;
    valueEnd: number;
}

/** Dotted path as callers give it, e.g. "PORT.PortP6.P63.Output_value". */
export function settingPath(location: SettingLocation): string {
    return [...location.path, location.name].join(".");
}

/**
 * Locate the escaped payload. Offsets returned by everything else are absolute
 * within `projectText`, so the payload's own position is all that is needed.
 */
function payloadRange(projectText: string): { start: number; end: number } {
    const match = ESCAPED_ROOT.exec(projectText);
    if (!match) {
        throw new PeripheralWriteError(
            "No Code Generator payload found in this project file. The project may not use " +
                "Code Generator, or it may be a plain application project.",
        );
    }
    return { start: match.index, end: match.index + match[0].length };
}

/**
 * Index every `<setting>` leaf in the payload, tracking the element stack so each
 * one carries the path that identifies it.
 *
 * Sibling elements can repeat a name -- Serial declares Channel0 under both SAU0
 * and SAU1 -- so paths are not guaranteed unique. Callers that need a single
 * target must reject an ambiguous match rather than pick one.
 */
export function indexSettings(projectText: string): SettingLocation[] {
    const { start, end } = payloadRange(projectText);
    const payload = projectText.slice(start, end);
    const out: SettingLocation[] = [];
    const stack: string[] = [];

    TAG.lastIndex = 0;
    for (let m = TAG.exec(payload); m !== null; m = TAG.exec(payload)) {
        const parts = TAG_PARTS.exec(m[1]);
        if (!parts) continue;
        const [, closing, name, attrText, selfClosing] = parts;

        if (closing === "/") {
            // Tolerate a stray close rather than corrupting the stack for the rest
            // of the file; an unbalanced payload is CS+'s problem, not ours.
            if (stack[stack.length - 1] === name) stack.pop();
            continue;
        }

        if (name === "setting") {
            const attrs: Record<string, string> = {};
            ATTR.lastIndex = 0;
            for (let a = ATTR.exec(attrText); a !== null; a = ATTR.exec(attrText)) {
                attrs[a[1]] = a[2];
            }
            // Only the SETTING block holds configured values. VAR and DIR describe
            // what the device *can* do; writing there would be meaningless.
            const inSettingBlock = stack[1] === "SETTING";
            if (inSettingBlock && attrs.name !== undefined) {
                // Offset of the value attribute's contents, absolute in projectText.
                const valueAttr = /\svalue="([^"]*)"/.exec(m[0]);
                if (valueAttr?.index !== undefined) {
                    const openQuote = m.index + valueAttr.index + valueAttr[0].indexOf('"') + 1;
                    out.push({
                        path: stack.slice(2),
                        name: attrs.name,
                        value: valueAttr[1],
                        valueStart: start + openQuote,
                        valueEnd: start + openQuote + valueAttr[1].length,
                    });
                }
            }
            if (selfClosing !== "/") stack.push(name);
            continue;
        }

        if (selfClosing !== "/") stack.push(name);
    }

    return out;
}

/** Values that would need escaping cannot be written without ambiguity. */
function rejectUnwritableValue(value: string): void {
    const bad = [...value].filter((c) => '<>&"'.includes(c));
    if (bad.length > 0) {
        throw new PeripheralWriteError(
            `Cannot write the value "${value}": it contains ${[...new Set(bad)].join(" ")}, ` +
                "which would have to be escaped twice inside the project file. Code Generator " +
                "settings are plain tokens; a value needing escapes means the path is wrong.",
        );
    }
}

export interface SettingChange {
    /** Dotted path, e.g. "PORT.PortP6.P63.Output_value". */
    path: string;
    from: string;
    to: string;
}

export interface WriteResult {
    text: string;
    changes: SettingChange[];
    /** Paths asked for whose value already matched. */
    unchanged: SettingChange[];
}

/**
 * Set one or more settings by dotted path.
 *
 * All edits are applied to one snapshot of the text and spliced back highest
 * offset first, so earlier edits cannot shift later offsets.
 */
export function setSettings(projectText: string, wanted: Record<string, string>): WriteResult {
    const index = indexSettings(projectText);
    const byPath = new Map<string, SettingLocation[]>();
    for (const location of index) {
        const key = settingPath(location);
        const list = byPath.get(key);
        if (list) list.push(location);
        else byPath.set(key, [location]);
    }

    const edits: { location: SettingLocation; change: SettingChange }[] = [];
    const unchanged: SettingChange[] = [];

    for (const [path, value] of Object.entries(wanted)) {
        rejectUnwritableValue(value);
        const found = byPath.get(path);
        if (!found || found.length === 0) {
            const near = [...byPath.keys()]
                .filter((k) => k.toLowerCase().endsWith(path.split(".").pop()?.toLowerCase() ?? ""))
                .slice(0, 5);
            throw new PeripheralWriteError(
                `No setting at "${path}". Only configured peripherals have settings at all -- ` +
                    "read the project with csplus_peripheral_settings first." +
                    (near.length > 0 ? `\nPaths ending in the same name: ${near.join(", ")}` : ""),
            );
        }
        if (found.length > 1) {
            throw new PeripheralWriteError(
                `"${path}" matches ${found.length} settings in this project, so it does not ` +
                    "identify one of them. This happens where a peripheral repeats a child " +
                    "name across units.",
            );
        }
        const location = found[0];
        const change = { path, from: location.value, to: value };
        if (location.value === value) unchanged.push(change);
        else edits.push({ location, change });
    }

    let text = projectText;
    for (const edit of [...edits].sort((a, b) => b.location.valueStart - a.location.valueStart)) {
        text =
            text.slice(0, edit.location.valueStart) +
            edit.change.to +
            text.slice(edit.location.valueEnd);
    }

    return { text, changes: edits.map((e) => e.change), unchanged };
}

export interface UsageClearResult {
    text: string;
    /** How many InUse/Init attributes were switched off. */
    cleared: number;
}

/**
 * Switch every function of a module off, in the project file.
 *
 * The engine has no working API for this. `SetFuncUsage(name, False)` returns
 * without error and leaves `GetFuncUsage` at 1; the StringCollection overload
 * does clear it in memory, but `project.Save()` writes the value back from the
 * macro control, so nothing survives. Measured on WDT: after a clean disable the
 * file still said `InUse="2"`, `r_systeminit.c` still called `R_WDT_Create()`,
 * and the link failed on a function Code Generator no longer emitted.
 *
 * Editing the stored flags does work, and is what this does -- but only as the
 * LAST step before regenerating, because the next engine save overwrites it.
 *
 * The func node is the block whose children are the module's files, told apart
 * from the same-named MACRO declaration by the `LibName=".c"` those carry.
 */
export function clearModuleFunctionUsage(
    projectText: string,
    moduleName: string,
): UsageClearResult {
    const { start, end } = payloadRange(projectText);
    const payload = projectText.slice(start, end);

    const open = `&lt;${moduleName}&gt;`;
    const close = `&lt;/${moduleName}&gt;`;
    let from = 0;
    let cleared = 0;
    let text = projectText;

    for (;;) {
        const blockStart = payload.indexOf(open, from);
        if (blockStart === -1) break;
        const blockEnd = payload.indexOf(close, blockStart);
        if (blockEnd === -1) break;
        from = blockEnd + close.length;

        const block = payload.slice(blockStart, blockEnd);
        // The MACRO declaration has the same tag name; only the func node lists files.
        if (!block.includes('LibName=".c"')) continue;

        const patched = block.replace(/\b(InUse|Init)="[^"]*"/g, '$1="0"');
        if (patched === block) continue;
        cleared += [...block.matchAll(/\b(?:InUse|Init)="(?!0")[^"]*"/g)].length;
        text =
            text.slice(0, start + blockStart) +
            patched +
            text.slice(start + blockStart + block.length);
    }

    return { text, cleared };
}

export interface PeripheralFlag {
    name: string;
    setFlag: string;
    /** Byte range of the SetFlag attribute's contents. */
    valueStart: number;
    valueEnd: number;
}

/**
 * Index the `SetFlag` of each peripheral declared in the MACRO block.
 *
 * "True" means configured, "False" means visited then turned off, and "" means
 * never touched. Only the first has a SETTING block, which is why enabling a
 * peripheral is not just a matter of flipping this flag.
 */
export function indexPeripheralFlags(projectText: string): PeripheralFlag[] {
    const { start, end } = payloadRange(projectText);
    const payload = projectText.slice(start, end);

    const macroStart = payload.indexOf("&lt;MACRO&gt;");
    const macroEnd = payload.indexOf("&lt;/MACRO&gt;", macroStart);
    if (macroStart === -1 || macroEnd === -1) return [];

    const block = payload.slice(macroStart, macroEnd);
    const out: PeripheralFlag[] = [];
    const stack: string[] = [];

    TAG.lastIndex = 0;
    for (let m = TAG.exec(block); m !== null; m = TAG.exec(block)) {
        const parts = TAG_PARTS.exec(m[1]);
        if (!parts) continue;
        const [, closing, name, , selfClosing] = parts;

        if (closing === "/") {
            if (stack[stack.length - 1] === name) stack.pop();
            continue;
        }
        // Peripherals are the direct children of MACRO; their own children
        // (Serial's channels, INTC's INTP) carry SetFlag too and must not match.
        const isPeripheral = stack.length === 1 && stack[0] === "MACRO";
        const flag = /\sSetFlag="([^"]*)"/.exec(m[0]);
        if (isPeripheral && flag?.index !== undefined) {
            const openQuote = m.index + flag.index + flag[0].indexOf('"') + 1;
            out.push({
                name,
                setFlag: flag[1],
                valueStart: start + macroStart + openQuote,
                valueEnd: start + macroStart + openQuote + flag[1].length,
            });
        }
        if (selfClosing !== "/") stack.push(name);
    }

    return out;
}
