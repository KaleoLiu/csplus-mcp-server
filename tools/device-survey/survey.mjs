/**
 * Survey what this CS+ installation can actually build for.
 *
 * Self-contained and offline: everything it reports comes from CS+ itself, not
 * from a datasheet or a web page, so it stays true for *this* installation and
 * cannot go stale against it.
 *
 *     node tools/device-survey/survey.mjs                 group and name every family
 *     node tools/device-survey/survey.mjs --build         also build one part per family
 *     node tools/device-survey/survey.mjs --codegen       also attach Code Generator, enable a
 *                                                         peripheral and check a driver appears
 *     node tools/device-survey/survey.mjs --out report.md write the report to a file
 *
 * Why it exists rather than a list in a document:
 *
 *   - The device files on disk are the wrong list. 790 of them, against 889
 *     names CS+ offers, and neither set contains the other.
 *   - Names are exact and some carry a package suffix. RL78/G16 looked
 *     unsupported until the offered name turned out to be R5F1211AxSP; a project
 *     for R5F1211A is created silently and written nowhere.
 *   - The family name is not derivable from the part number. CS+ keeps that
 *     mapping in a DLL, so the only way to learn it is to make a project for a
 *     part and ask what it says the device is.
 *
 * Building is opt-in because it is the slow half: creating and building one
 * project per family takes a few minutes, against seconds for the listing.
 */
import { defaultHostProject } from "./host-project.mjs";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;

const args = process.argv.slice(2);
const wantBuild = args.includes("--build");
const wantCodegen = args.includes("--codegen");
const outIndex = args.indexOf("--out");
const outPath = outIndex === -1 ? null : args[outIndex + 1];

/** Any project will do; CS+ will not run a script without one open. */
const HOST = process.env.HOST_PROJECT ?? defaultHostProject();

if (!existsSync(HOST)) {
    process.stderr.write(
        `No host project at ${HOST}.\nPass one with HOST_PROJECT=<path to any .mtpj>.\n`,
    );
    process.exit(2);
}

const { loadConfig } = await import(`${REPO}dist/config/config.js`);
const config = loadConfig();

async function tool(path, toolArgs) {
    const mod = await import(`${REPO}dist/tools/${path}.js`);
    const result = await mod.createHandler(config)(toolArgs);
    const text = result.content.map((c) => c.text ?? "").join("\n");
    try {
        return { ok: !result.isError, payload: JSON.parse(text), text };
    } catch {
        return { ok: !result.isError, payload: null, text };
    }
}

/* ---------------------------------------------------------------- listing */

process.stderr.write("Asking CS+ which devices it offers...\n");
const listed = await tool("project/csplus-list-devices", { hostProject: HOST });
if (!listed.ok || !listed.payload) {
    process.stderr.write(`Could not read the device list: ${listed.text}\n`);
    process.exit(1);
}
const devices = listed.payload.devices;
process.stderr.write(`  ${devices.length} device names\n`);

/**
 * Group by the part-number stem. This is a guess at the family boundary and is
 * only used to pick representatives -- the family *name* comes from CS+ below,
 * never from the stem.
 */
const groups = new Map();
for (const name of devices) {
    const stem = name.slice(0, 6);
    if (!groups.has(stem)) groups.set(stem, []);
    groups.get(stem).push(name);
}
process.stderr.write(`  ${groups.size} part-number stems\n\n`);

/* ------------------------------------------------- naming and building --- */

const WORK = join(tmpdir(), `csplus-device-survey-${process.pid}`);
mkdirSync(WORK, { recursive: true });

const rows = [];
let index = 0;
for (const [stem, members] of [...groups].sort()) {
    index++;
    const part = members[0];
    const safe = part.replace(/[^A-Za-z0-9]/g, "_");
    const dir = join(WORK, safe);
    mkdirSync(dir, { recursive: true });
    const project = join(dir, `${safe}.mtpj`);

    process.stderr.write(`[${index}/${groups.size}] ${stem} via ${part} ... `);

    const created = await tool("project/csplus-create-project", {
        path: project,
        device: part,
        hostProject: HOST,
        compiler: "CC_RL",
        kind: "Application",
        withCodeGenerator: wantCodegen,
    });

    const row = {
        stem,
        parts: members.length,
        sample: part,
        family: null,
        device: null,
        built: null,
        codegen: null,
        drivers: null,
    };

    if (created.ok) {
        const info = await tool("project/csplus-project-info", { projectPath: project });
        /* `nickname` is the family as CS+ words it -- "RL78/G13 (ROM:64KB)".
           `device` is just the part number back again, which is what the first
           version of this reported after guessing the field name and falling
           through to it: a table of families whose every entry was a part. */
        row.family = info.payload?.nickname ?? null;
        row.device = info.payload?.device ?? null;

        if (wantCodegen) {
            row.codegen = created.payload?.codeGenerator?.attached === true;
            if (row.codegen) {
                /* Enabling a peripheral and finding its driver is the difference
                   between a project that merely has a configuration and one that
                   can be operated. */
                await tool("codegen/csplus-enable-peripheral", {
                    projectPath: project,
                    peripherals: ["ADC"],
                });
                row.drivers = readdirSync(dir).filter((f) => /^r_cg_\w+\.c$/.test(f)).length;
            }
        }

        if (wantBuild) {
            const build = await tool("build/csplus-build", { projectPath: project });
            /* CS+ exits 0 whatever happens, so the artifact is the verdict. */
            row.built =
                existsSync(join(dir, "DefaultBuild", `${safe}.abs`)) ||
                existsSync(join(dir, "DefaultBuild", `${safe}.mot`));
        }
    } else {
        row.family = `(create failed: ${created.text.split("\n")[0].slice(0, 60)})`;
    }

    rows.push(row);
    process.stderr.write(`${row.family ?? "?"}${row.built === null ? "" : row.built ? "  built" : "  BUILD FAILED"}\n`);
}

rmSync(WORK, { recursive: true, force: true });

/* ----------------------------------------------------------------- report */

const lines = [
    "# RL78 devices this CS+ installation offers",
    "",
    `Read from CS+ itself, not from a datasheet: ${devices.length} device names across`,
    `${groups.size} part-number stems. Family names come from creating a project for one`,
    "part of each stem and asking CS+ what it made.",
    "",
    `| Family (as CS+ names it) | Stem | Parts | Sample name |${wantCodegen ? " Code Generator |" : ""}${wantBuild ? " Builds |" : ""}`,
    `|---|---|---|---|${wantCodegen ? "---|" : ""}${wantBuild ? "---|" : ""}`,
];
for (const row of rows) {
    lines.push(
        `| ${row.family ?? "?"} | ${row.stem} | ${row.parts} | \`${row.sample}\` |` +
            (wantCodegen
                ? ` ${row.codegen ? `yes (${row.drivers} drivers)` : "not supported"} |`
                : "") +
            (wantBuild ? ` ${row.built ? "yes" : "no"} |` : ""),
    );
}
lines.push(
    "",
    "Names are exact. Some carry a package suffix -- `R5F1211AxSP`, not `R5F1211A` --",
    "and csplus_create_project fails silently on a name CS+ does not have, so check",
    "with csplus_list_devices first.",
    "",
);

const report = lines.join("\n");
if (outPath) {
    writeFileSync(outPath, report);
    process.stderr.write(`\nWritten to ${outPath}\n`);
} else {
    process.stdout.write(`\n${report}`);
}
