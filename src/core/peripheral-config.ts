/**
 * Reader for the Code Generator payload embedded in a CS+ project file.
 *
 * A `.mtpj` carries the whole Code Generator state as HTML-escaped XML under a
 * device-named root (`<RL78G13>`), split into four blocks:
 *
 *   VAR      clock variables and which peripherals each one affects
 *   DIR      the device capability map -- which pins each peripheral can use,
 *            per package. Much the largest block (~99 KB on RL78/G13).
 *   MACRO    declares every peripheral the device has, with a SetFlag saying
 *            whether it has been configured
 *   SETTING  the configured values, and ONLY for peripherals that have been
 *            configured -- an untouched peripheral has no entry at all
 *
 * Everything here is read-only; `peripheral-write.ts` does the writing, and
 * `codegen-script.ts` regenerates the sources afterwards. Until it does, a
 * changed setting leaves the project's code and its configuration disagreeing.
 * See ../../docs/codegen-trigger-conclusion.md.
 */

/** The payload is stored escaped, so its tags appear as &lt;...&gt; in the file. */
const ESCAPED_ROOT = /&lt;([A-Za-z][A-Za-z0-9_]*)&gt;\s*&lt;VAR&gt;[\s\S]*?&lt;\/\1&gt;/;

export interface PeripheralDeclaration {
    /** Tag name as CS+ writes it, e.g. "WDT", "Serial", "TAU". */
    name: string;
    /**
     * "True" = configured, "False" = visited then disabled, "" = never touched.
     * Only the first two have a SETTING block.
     */
    setFlag: string;
    configured: boolean;
    /** CS+ help topic id, e.g. "watchdogtimer". Absent on some peripherals. */
    helpId?: string;
    /** CS+ marks some peripherals as prepared regardless of SetFlag. */
    prepared?: boolean;
    /** Sub-elements declared under the peripheral, e.g. Serial's Channel0..3. */
    children: string[];
}

/** A settings node: leaf values plus nested groups, mirroring the XML. */
export interface SettingsNode {
    values: Record<string, string>;
    groups: Record<string, SettingsNode>;
}

export interface CodeGeneratorConfig {
    /** Root tag, which is the device family, e.g. "RL78G13". */
    deviceFamily: string;
    declarations: PeripheralDeclaration[];
    /** Keyed by peripheral name; only configured peripherals appear. */
    settings: Record<string, SettingsNode>;
    /** Byte sizes of each block, useful for spotting a truncated project file. */
    blockSizes: Record<string, number>;
}

export class PeripheralConfigError extends Error {}

function unescapeXml(text: string): string {
    return text
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");
}

/** Pull one top-level block out of the payload by tag name. */
function block(payload: string, tag: string): string | null {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(payload);
    return m ? m[1] : null;
}

/** `<setting name="x" value="y" />` or any `<Group ...>` / `<SelfClosing ... />`. */
const ELEMENT = /<([A-Za-z][A-Za-z0-9_]*)((?:\s+[A-Za-z][A-Za-z0-9_]*="[^"]*")*)\s*(\/?)>/g;

/** Find the index just past `</name>` that closes the element opened at `from`. */
function findClose(xml: string, name: string, from: number): number {
    const open = new RegExp(`<${name}(?:\\s[^>]*)?>`, "g");
    const close = new RegExp(`</${name}>`, "g");
    open.lastIndex = from;
    close.lastIndex = from;

    let depth = 1;
    let closeMatch = close.exec(xml);
    let openMatch = open.exec(xml);

    while (closeMatch !== null) {
        // Any nested open of the same name before this close deepens the nesting.
        while (openMatch !== null && openMatch.index < closeMatch.index) {
            depth++;
            openMatch = open.exec(xml);
        }
        depth--;
        if (depth === 0) return closeMatch.index + closeMatch[0].length;
        closeMatch = close.exec(xml);
    }
    return -1;
}

/**
 * Parse a settings subtree in one forward pass.
 *
 * Written by hand rather than with an XML library because the payload mixes
 * `<setting name= value=/>` leaves with arbitrarily nested grouping elements
 * (PORT nests three deep: PORT > PortP0 > P00), and a generic parser would need
 * as much post-processing as this does work.
 *
 * The scan must stay sequential and skip over a group's whole extent once it
 * recurses: collecting every `<setting>` in the subtree up front, then recursing,
 * would assign a child's leaves to its parent and leave the child empty.
 * Sibling elements can repeat a name (Serial declares Channel0 under both SAU0
 * and SAU1), so closing tags are matched with depth counting rather than the
 * first `</name>` found.
 */
function parseSettingsNode(xml: string): SettingsNode {
    const node: SettingsNode = { values: {}, groups: {} };

    ELEMENT.lastIndex = 0;
    let match = ELEMENT.exec(xml);

    while (match !== null) {
        const [whole, name, attrText, selfClosing] = match;

        if (name === "setting") {
            const attrs = Object.fromEntries(
                [...attrText.matchAll(/([A-Za-z][A-Za-z0-9_]*)="([^"]*)"/g)].map((a) => [
                    a[1],
                    a[2],
                ]),
            );
            if (attrs.name !== undefined) node.values[attrs.name] = attrs.value ?? "";
            match = ELEMENT.exec(xml);
            continue;
        }

        if (selfClosing === "/") {
            // Carries no settings of its own; nothing to descend into.
            match = ELEMENT.exec(xml);
            continue;
        }

        const contentStart = match.index + whole.length;
        const afterClose = findClose(xml, name, contentStart);
        if (afterClose === -1) {
            match = ELEMENT.exec(xml);
            continue;
        }

        const inner = xml.slice(contentStart, afterClose - `</${name}>`.length);
        // A repeated sibling name (Serial's two Channel0 blocks) would otherwise
        // clobber the earlier one; keep both by suffixing.
        let key = name;
        for (let n = 2; node.groups[key] !== undefined; n++) key = `${name}#${n}`;
        node.groups[key] = parseSettingsNode(inner);

        ELEMENT.lastIndex = afterClose;
        match = ELEMENT.exec(xml);
    }

    return node;
}

function parseDeclarations(macroXml: string): PeripheralDeclaration[] {
    const out: PeripheralDeclaration[] = [];
    // Peripherals sit at one indent level inside <MACRO>.
    const entry =
        /<([A-Za-z][A-Za-z0-9_]*)((?:\s+[A-Za-z][A-Za-z0-9_]*="[^"]*")*)\s*>([\s\S]*?)<\/\1>/g;

    for (const m of macroXml.matchAll(entry)) {
        const attrText = m[2] ?? "";
        const attrs: Record<string, string> = {};
        for (const a of attrText.matchAll(/([A-Za-z][A-Za-z0-9_]*)="([^"]*)"/g)) {
            attrs[a[1]] = a[2];
        }
        // Only elements carrying SetFlag are peripherals; the rest are children.
        if (!("SetFlag" in attrs)) continue;

        out.push({
            name: m[1],
            setFlag: attrs.SetFlag,
            configured: attrs.SetFlag.toLowerCase() === "true",
            helpId: attrs.HelpID,
            prepared: attrs.Prepared ? attrs.Prepared.toLowerCase() === "true" : undefined,
            children: [...m[3].matchAll(/<([A-Za-z][A-Za-z0-9_]*)[\s/>]/g)].map((c) => c[1]),
        });
    }

    return out;
}

export function parseCodeGeneratorConfig(projectFileText: string): CodeGeneratorConfig {
    const rootMatch = ESCAPED_ROOT.exec(projectFileText);
    if (!rootMatch) {
        throw new PeripheralConfigError(
            "No Code Generator payload found in this project file. The project may not use " +
                "Code Generator, or it may be a plain application project.",
        );
    }

    const payload = unescapeXml(rootMatch[0]);
    const deviceFamily = rootMatch[1];

    const macroXml = block(payload, "MACRO");
    const settingXml = block(payload, "SETTING");

    const settings: Record<string, SettingsNode> = {};
    if (settingXml) {
        const parsed = parseSettingsNode(settingXml);
        Object.assign(settings, parsed.groups);
    }

    return {
        deviceFamily,
        declarations: macroXml ? parseDeclarations(macroXml) : [],
        settings,
        blockSizes: {
            VAR: block(payload, "VAR")?.length ?? 0,
            DIR: block(payload, "DIR")?.length ?? 0,
            MACRO: macroXml?.length ?? 0,
            SETTING: settingXml?.length ?? 0,
        },
    };
}

/**
 * Find a declaration's settings.
 *
 * The two blocks do not always agree on the name: MACRO declares the timer as
 * `TAU` while SETTING files its values under `TAU0`, the unit CS+ actually
 * configured. Falling back to the declaration's children covers that.
 */
export function settingsFor(
    config: CodeGeneratorConfig,
    declaration: PeripheralDeclaration,
): { key: string; node: SettingsNode } | null {
    const direct = config.settings[declaration.name];
    if (direct) return { key: declaration.name, node: direct };

    for (const child of declaration.children) {
        const node = config.settings[child];
        if (node) return { key: child, node };
    }
    return null;
}

/** Resolve a user-supplied peripheral name against declarations and settings. */
export function resolvePeripheral(
    config: CodeGeneratorConfig,
    wanted: string,
): {
    declaration?: PeripheralDeclaration;
    settingsKey?: string;
    node?: SettingsNode;
} {
    const lower = wanted.toLowerCase();

    const declaration =
        config.declarations.find((d) => d.name.toLowerCase() === lower) ??
        config.declarations.find((d) => d.children.some((c) => c.toLowerCase() === lower));

    // The caller may name either the declaration or the settings key.
    const byExactKey = Object.keys(config.settings).find((k) => k.toLowerCase() === lower);
    if (byExactKey) {
        return { declaration, settingsKey: byExactKey, node: config.settings[byExactKey] };
    }

    if (declaration) {
        const found = settingsFor(config, declaration);
        if (found) return { declaration, settingsKey: found.key, node: found.node };
        return { declaration };
    }
    return {};
}

/** Total leaf settings in a node, including every nested group. */
export function countSettings(node: SettingsNode): number {
    return (
        Object.keys(node.values).length +
        Object.values(node.groups).reduce((sum, g) => sum + countSettings(g), 0)
    );
}

/** Flatten a node to `Group.Sub.key` = value, for a readable summary. */
export function flattenSettings(node: SettingsNode, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(node.values)) {
        out[prefix ? `${prefix}.${k}` : k] = v;
    }
    for (const [name, group] of Object.entries(node.groups)) {
        Object.assign(out, flattenSettings(group, prefix ? `${prefix}.${name}` : name));
    }
    return out;
}
