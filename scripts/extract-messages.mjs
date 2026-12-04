#!/usr/bin/env node
/**
 * Build src/data/messages.json from the Renesas message manuals.
 *
 * Two sources, because they cover different code ranges: Message.chm holds the
 * CS+ IDE messages (E02xxxxx, E17xxxxx, ...) while Compiler-CCRL.chm holds the
 * compiler, assembler and linker messages (E05xxxxx, W05xxxxx, ...). A build
 * failure quotes the latter, so both are needed.
 *
 * Re-run after a CS+ or CC-RL upgrade; the output is committed so the server
 * needs no access to the installation at runtime.
 *
 *   node scripts/extract-messages.mjs
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDirs = [
    { dir: join(root, "docs", "chm", "Message", "Output"), origin: "CS+" },
    { dir: join(root, "docs", "chm", "Compiler-CCRL", "Output"), origin: "CC-RL" },
];
const outFile = join(root, "src", "data", "messages.json");

/** Strip markup, keeping block boundaries as newlines. */
function toText(html) {
    return html
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|tr|li|h\d|td|table)>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/[ \t ]+/g, " ")
        .replace(/\n\s*\n+/g, "\n");
}

const CODE = /^\s*([CEFMQW]\d{7})\s*$/;
const SECTION = /^\s*\[(Message|Explanation|Action by User)\]\s*$/;

const messages = {};
let files = 0;

const catalogue = [];
for (const { dir, origin } of sourceDirs) {
    if (!existsSync(dir)) {
        console.warn(`skipped (not extracted): ${dir}`);
        continue;
    }
    for (const name of readdirSync(dir).filter((f) => /^er_.*msglist\.html$/i.test(f))) {
        catalogue.push({ path: join(dir, name), origin });
    }
}

for (const { path, origin } of catalogue) {
    files++;
    const lines = toText(readFileSync(path, "utf-8")).split("\n");

    let code = null;
    let field = null;
    let buffer = [];

    const flush = () => {
        if (code && field && buffer.length > 0) {
            const key = field === "Action by User" ? "action" : field.toLowerCase();
            const text = buffer.join(" ").replace(/\s+/g, " ").trim();
            // A handful of codes (e.g. C0149999) repeat the same [Message]/[Explanation]
            // heading twice for what the manual treats as separate, unrelated entries
            // filed under one shared code. Joining those with a space produces a single
            // run-on sentence that reads as one (garbled) message; a newline keeps them
            // as the distinct blocks the manual presents instead.
            if (text) messages[code][key] = messages[code][key] ? `${messages[code][key]}\n${text}` : text;
        }
        buffer = [];
    };

    for (const line of lines) {
        const codeMatch = CODE.exec(line);
        if (codeMatch) {
            flush();
            code = codeMatch[1];
            field = null;
            messages[code] ??= { code, origin };
            continue;
        }

        const sectionMatch = SECTION.exec(line);
        if (sectionMatch) {
            flush();
            field = sectionMatch[1];
            continue;
        }

        if (code && field) buffer.push(line.trim());
    }
    flush();
}

// Entries whose [Message] never materialised are table noise, not real messages.
for (const [code, entry] of Object.entries(messages)) {
    if (!entry.message) delete messages[code];
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(messages, null, 0)}\n`, "utf-8");

const byPrefix = {};
for (const code of Object.keys(messages)) {
    byPrefix[code[0]] = (byPrefix[code[0]] ?? 0) + 1;
}
const withExplanation = Object.values(messages).filter((m) => m.explanation).length;

const byOrigin = {};
for (const m of Object.values(messages)) {
    byOrigin[m.origin] = (byOrigin[m.origin] ?? 0) + 1;
}

console.log(`source files : ${files}`);
console.log(`messages     : ${Object.keys(messages).length}`);
console.log(`by prefix    : ${JSON.stringify(byPrefix)}`);
console.log(`by origin    : ${JSON.stringify(byOrigin)}`);
console.log(`with detail  : ${withExplanation}`);
console.log(`written      : ${outFile}`);
