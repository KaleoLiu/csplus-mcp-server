/**
 * What does each family's peripheral actually offer?
 *
 * The matrix answers "can it be switched on", which is one bit per cell. This
 * answers the question underneath it: for a given peripheral, what are the
 * legal values on each part -- read from the engine, not from a datasheet and
 * not from memory.
 *
 * ADC is why this exists. `ADC.Resolution = "12bit"` was measured twice with
 * opposite results: silently accepted on an RL78/G13 (and the converter set to
 * 10-bit anyway), refused outright on an RL78/G14. Both were written down as
 * general engine behaviour, neither said which part it was, and the twelve
 * other families were never asked. The resolutions differ across RL78 -- some
 * parts are 8/10-bit, some go to 12 -- so "12bit is refused" and "12bit is
 * substituted" are not competing theories about the engine at all. They are two
 * parts.
 *
 * A list control's items are the authoritative answer, because that is what the
 * engine will accept, and reading them is the same operation as the rule in
 * CLAUDE.md 1.2d used the right way round: never carry an index between
 * devices, read the items and set them by text.
 *
 *   node tools/device-survey/control-items.mjs [--peripheral ADC] [--only PART,PART]
 *
 * One CS+ session per family. About a minute each, so fifteen for the set.
 * Do not start it while another CS+ measurement is running -- CS+ is a GUI
 * application and two sessions sharing a work directory delete each other's
 * files.
 */
import { defaultHostProject } from "./host-project.mjs";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FAMILIES } from "./matrix-plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;
const HOST =
    process.env.HOST_PROJECT ??
    defaultHostProject();
const WORK = process.env.WORK_DIR ?? join(tmpdir(), "csplus-control-items");

const argv = process.argv.slice(2);
const argOf = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i === -1 ? fallback : argv[i + 1];
};
const PERIPHERAL = argOf("--peripheral", "ADC");
const OUT = argOf("--out", join(WORK, "control-items.jsonl"));
const ONLY = (argOf("--only", "") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const { loadConfig } = await import(`${REPO}dist/config/config.js`);
const config = loadConfig();

const tool = async (path, args) => {
    const mod = await import(`${REPO}dist/tools/${path}.js`);
    const result = await mod.createHandler(config)(args);
    const text = result.content.map((c) => c.text ?? "").join("\n");
    try {
        return { ok: !result.isError, payload: JSON.parse(text), text };
    } catch {
        return { ok: !result.isError, payload: null, text };
    }
};

const say = (line) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const rows = [];

for (const [device, family] of FAMILIES) {
    if (ONLY.length && !ONLY.includes(device)) continue;
    say(`=== ${family}  ${device}`);

    const dir = join(WORK, device);
    mkdirSync(dir, { recursive: true });
    const project = join(dir, `${device}.mtpj`);

    const created = await tool("project/csplus-create-project", {
        path: project,
        device,
        hostProject: HOST,
        compiler: "CC_RL",
        kind: "Application",
        withCodeGenerator: true,
    });
    if (created.payload?.codeGenerator?.attached !== true) {
        say("  code generator not attached -- skipped");
        rows.push({ family, device, error: "code generator not attached" });
        continue;
    }

    /* Controls only exist once the peripheral has a macro. Enabling and
       generating in one session is what made PORT look like it timed out
       across the F families, so this never generates. */
    const enabled = await tool("codegen/csplus-enable-peripheral", {
        projectPath: project,
        peripherals: [PERIPHERAL],
        generate: false,
    });
    if (!enabled.ok) {
        say(`  ${PERIPHERAL} could not be enabled: ${enabled.text.split("\n")[0].slice(0, 110)}`);
        rows.push({ family, device, error: "enable failed" });
        continue;
    }

    const read = await tool("codegen/csplus-peripheral-controls", {
        projectPath: project,
        peripherals: [PERIPHERAL],
    });
    const controls = read.payload?.peripherals?.[0]?.controls ?? [];
    if (!controls.length) {
        /* Not "this part has no options" -- see rl78-peripherals-controls.md,
           where exactly that reading was wrong about TAU0 on every family. */
        say(`  no controls read (${read.ok ? "empty result" : read.text.split("\n")[0].slice(0, 90)})`);
    }

    const settings = await tool("codegen/csplus-peripheral-settings", {
        projectPath: project,
        peripheral: PERIPHERAL,
    });

    const row = {
        family,
        device,
        peripheral: PERIPHERAL,
        controls: controls.map((c) => ({
            name: c.name,
            kind: c.kind,
            index: c.index,
            label: c.label ?? null,
            items: c.items ?? null,
        })),
        settings: settings.payload?.settings ?? null,
    };
    rows.push(row);
    appendFileSync(OUT, `${JSON.stringify(row)}\n`, "utf8");

    const lists = row.controls.filter((c) => (c.items ?? []).length);
    say(`  ${row.controls.length} controls, ${lists.length} with items`);
    for (const c of lists) {
        say(`    ${c.name}[${c.index}]  ${c.items.join(" | ")}`);
    }
}

/*
 * The report is per item text rather than per control name, because the name is
 * the part that varies (`cmbChnlFun` / `imgcmbChnlFun`) while the text is what
 * the tools are told to match on.
 */
console.log(`# What each family's ${PERIPHERAL} offers\n`);
console.log(
    "Read from the engine with `csplus_peripheral_controls`, one part per family.\n" +
        "Items are the values the engine will accept; set them by text, never by index --\n" +
        "the same position means a different thing on a different part (CLAUDE.md 1.2d).\n",
);
console.log("| Family | Part | Control | Items |");
console.log("|---|---|---|---|");
for (const r of rows) {
    if (r.error) {
        console.log(`| ${r.family} | \`${r.device}\` | -- | *${r.error}* |`);
        continue;
    }
    const lists = r.controls.filter((c) => (c.items ?? []).length);
    if (!lists.length) {
        console.log(`| ${r.family} | \`${r.device}\` | -- | *no list control* |`);
        continue;
    }
    for (const c of lists) {
        console.log(
            `| ${r.family} | \`${r.device}\` | \`${c.name}\` | ${c.items.join(" · ")} |`,
        );
    }
}
