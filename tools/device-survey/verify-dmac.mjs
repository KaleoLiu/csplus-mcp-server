/**
 * What does DMAC need in the project before it generates?
 *
 * DMAC has no macro and no input controls, even after the CS+ GUI has fully
 * configured it -- so neither the control route nor csplus_enable_peripheral can
 * switch it on. A GUI-made RL78/G13 project shows the whole difference is three
 * things in the file, none of which needs a macro:
 *
 *     <DMAC SetFlag>         False -> True
 *     R_DMAC*_Create InUse   2 (present, unused) -> 1 (in use)
 *     <DMA0> settings block  absent -> nine plain string settings
 *
 * Measured on that part: flags alone generate an empty R_DMAC0_Create; flags
 * plus the settings block generate a driver identical to the GUI's, line for
 * line, and it builds.
 *
 * The question this answers is how *little* of that block is needed, because the
 * GUI's version carries device-specific values -- `SFRAddress = "ADCR -
 * 0x000fff1e"` is an address on that part and nothing on another. Copying it
 * between devices would be accepted, would compile, and would point the transfer
 * somewhere else: the same shape as the trigger-source index that means a
 * different source on a different part.
 *
 * So each family is tried with a minimal block first, then a larger one, and the
 * smallest that produces a real driver is what a tool could safely write.
 *
 * No hardware. Create, generate, build.
 *
 *   node tools/device-survey/verify-dmac.mjs [--out FILE]
 */
import { defaultHostProject } from "./host-project.mjs";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;
const HOST =
    process.env.HOST_PROJECT ??
    defaultHostProject();
const WORK = process.env.WORK_DIR ?? join(tmpdir(), "csplus-dmac-sweep");

const argv = process.argv.slice(2);
const argOf = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i === -1 ? fallback : argv[i + 1];
};
const OUT = argOf("--out", join(WORK, "dmac.jsonl"));
const ONLY = (argOf("--only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);

/** The families whose Code Generator offers DMAC, from the device survey. */
const FAMILIES = [
    ["R5F1006A", "RL78/G13"],
    ["R5F1016A", "RL78/G13 (second stem)"],
    ["R5F10266", "RL78/G12"],
    ["R5F1076C", "RL78/I1A"],
    ["R5F10968", "RL78/F12"],
    ["R5F10E8A", "RL78/G1A"],
    ["R5F10RB8", "RL78/L12"],
    ["R5F140FK", "RL78/G13A"],
];

/**
 * Candidate settings blocks, smallest first.
 *
 * Deliberately no addresses: `SFRAddress` and `RAM_address` are values for one
 * part, and a tool that copied them would be writing a plausible wrong answer.
 * If the engine fills them in from a bare "Operation = used", then a generic
 * recipe exists; if it does not, DMAC needs the caller to say where the transfer
 * goes, and that is worth knowing before designing the tool.
 */
/*
 * Three vocabularies, not one.
 *
 * The first sweep found five families generating from `Operation = used` and
 * three -- F12, G1A, L12 -- staying empty however much of that block was
 * written. The reason was not the amount: they do not use those words at all.
 * GUI-made projects for two of the three name the same switch differently:
 *
 *     G13, G13A, G12, I1A   Operation = used            (a string)
 *     RL78/G1A              DMA_MODULE_USED = true      (a boolean pair)
 *     RL78/L12              MODULE_USED = true          (the same pair, unprefixed)
 *
 * which is the divergence ADC already shows (`AD_convertion` against
 * `ADC_USED`+`ADC_UNUSED` against `ADC_UNUSE`). So try each in turn and keep
 * whichever generates, exactly as the ADC path does.
 *
 * F12 has no GUI-made baseline -- the template for it leaves DMAC off -- so its
 * vocabulary is not known in advance; it is here to be measured, not assumed.
 */
const VOCABULARIES = [
    { name: "Operation", settings: { Operation: "used" } },
    { name: "MODULE_USED", settings: { MODULE_USED: "true", MODULE_UNUSE: "false" } },
    {
        name: "DMA_MODULE_USED",
        settings: { DMA_MODULE_USED: "true", DMA_MODULE_UNUSE: "false" },
    },
];

/*
 * A second depth, only for a vocabulary whose switch alone produced nothing.
 * On the `Operation` families the engine filled in direction, size, addresses
 * and count by itself; whether the boolean vocabularies do the same is the
 * question. Still no addresses -- `SFRAddress = "ADCR - 0x000fff1e"` is a value
 * for one part, and a tool that copied it would be writing a plausible wrong
 * answer onto every other.
 */
const DEEPER = {
    Operation: { Transfer_direction: "SFR to RAM", Data_size: "8 bits" },
    MODULE_USED: {
        TRANSFER_RAM_TO_SFR: "false",
        TRANSFER_SFR_TO_RAM: "true",
        TRANSFER_8_BITS: "true",
        TRANSFER_16_BITS: "false",
    },
    DMA_MODULE_USED: {
        DMA_TRANSFER_RAM_TO_SFR: "false",
        DMA_TRANSFER_SFR_TO_RAM: "true",
        DMA_TRANSFER_8_BITS: "true",
        DMA_TRANSFER_16_BITS: "false",
    },
};

/** switch alone, then switch plus direction and size, for each vocabulary. */
const BY_VOCABULARY = VOCABULARIES.flatMap((v) => [
    { name: `${v.name}`, settings: v.settings },
    { name: `${v.name} + direction, size`, settings: { ...v.settings, ...DEEPER[v.name] } },
]);

/*
 * All three switches written together, which is the question a tool has to
 * answer: can it write one block for any part, or must it probe?
 *
 * Probing costs a generate per candidate -- up to three sessions before the
 * peripheral is on. Writing all three costs nothing extra if a part ignores the
 * words it does not know, which is what the sweep above suggests: `Operation`
 * on an L12 produced an empty driver rather than a wrong one. "Ignored" is not
 * the same as "harmless", though, so this is measured on one part of each
 * vocabulary rather than assumed.
 */
const COMBINED = [
    {
        name: "all three switches at once",
        settings: VOCABULARIES.reduce((all, v) => ({ ...all, ...v.settings }), {}),
    },
];

const VARIANTS = argv.includes("--combined") ? COMBINED : BY_VOCABULARY;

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

/** Register writes inside R_DMAC0_Create, which is the only claim that counts. */
const createBody = (dir) => {
    const f = join(dir, "r_cg_dmac.c");
    if (!existsSync(f)) return null;
    const code = readFileSync(f, "utf8");
    const at = code.indexOf("void R_DMAC0_Create(void)");
    if (at < 0) return null;
    const open = code.indexOf("{", at);
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === "{") depth++;
        else if (code[i] === "}" && --depth === 0) {
            return code.slice(open + 1, i);
        }
    }
    return null;
};

const writesIn = (body) =>
    body ? body.split("\n").map((l) => l.trim()).filter((l) => /^\w+\s*=/.test(l)) : [];

/** The project stores the Code Generator tree escaped, so write it escaped. */
const escaped = (settings) => {
    const lines = Object.entries(settings)
        .map(([k, v]) => `      &lt;setting name="${k}" value="${v}" /&gt;`)
        .join("\n");
    return `&lt;DMA0&gt;\n${lines}\n    &lt;/DMA0&gt;`;
};

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const say = (line) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
const rows = [];
const record = (row) => {
    rows.push(row);
    appendFileSync(OUT, `${JSON.stringify(row)}\n`, "utf8");
};

for (const [device, family] of FAMILIES) {
    if (ONLY.length && !ONLY.includes(device)) continue;
    say(`=== ${family}  ${device}`);
    /* Stop at the first vocabulary that generates: the rest would only be
       measuring the same answer again, at a minute a cell. */
    let generated = false;
    for (const variant of VARIANTS) {
        if (generated) break;
        const dir = join(WORK, device, variant.name.replace(/[^a-z]+/gi, "-"));
        const row = { family, device, variant: variant.name, wrote: 0, builds: false, note: null };
        try {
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
                row.note = "code generator not attached";
                record(row);
                continue;
            }
            const enabled = await tool("codegen/csplus-enable-peripheral", {
                projectPath: project,
                peripherals: ["DMAC"],
                generate: false,
            });
            if (!enabled.ok) {
                row.note = `enable failed: ${enabled.text.split("\n")[0].slice(0, 120)}`;
                record(row);
                continue;
            }

            let text = readFileSync(project, "utf8");
            const before = text;
            text = text.replace(/(&lt;DMAC HelpID="dmac" SetFlag=")False(")/, "$1True$2");
            text = text.replace(
                /(R_DMAC\d_(?:Create|Start|Stop|Set_SoftwareTriggerOn) UserName="[^"]*" LibName="[^"]*" InUse=")2(")/g,
                "$11$2",
            );
            const settingEnd = text.indexOf("&lt;/SETTING&gt;");
            if (settingEnd < 0) {
                row.note = "no SETTING block to insert into";
                record(row);
                continue;
            }
            text = text.slice(0, settingEnd) + escaped(variant.settings) + text.slice(settingEnd);
            if (text === before) {
                row.note = "nothing was changed -- the flags did not match";
                record(row);
                continue;
            }
            writeFileSync(project, text, "utf8");

            await tool("codegen/csplus-generate-code", { projectPath: project });
            const writes = writesIn(createBody(dir));
            row.wrote = writes.length;
            row.sample = writes.slice(0, 4);

            const build = await tool("build/csplus-build", { projectPath: project });
            row.builds = existsSync(join(dir, "DefaultBuild", `${device}.abs`));
            /* Writing registers is the claim; building is the other half of it.
               Neither alone is a working peripheral. */
            if (row.wrote > 0 && row.builds) generated = true;
            if (!row.builds) {
                const diag = build.text.split("--- Diagnostics ---")[1] ?? build.text;
                row.buildErrors = diag
                    .split("\n")
                    .map((l) => l.trim())
                    .filter((l) => /error/i.test(l))
                    .slice(0, 2);
            }
            say(
                `  ${variant.name.padEnd(30)} writes=${row.wrote} builds=${row.builds}` +
                    `${row.buildErrors ? ` -- ${row.buildErrors[0]}` : ""}`,
            );
        } catch (err) {
            row.note = err instanceof Error ? err.message.slice(0, 160) : String(err);
            say(`  ${variant.name}: threw -- ${row.note}`);
        }
        record(row);
    }
}

console.log("# What DMAC needs before it generates\n");
console.log(
    "DMAC has no macro and no controls, so it is switched on by writing the project\n" +
        "file directly: `SetFlag` True, the `R_DMAC*_Create` usage flags to 1, and a\n" +
        "`<DMA0>` settings block. This measures how little of that block is enough.\n",
);
console.log("| Family | Part | Settings written | Registers in `R_DMAC0_Create` | Builds |");
console.log("|---|---|---|---|---|");
for (const r of rows) {
    console.log(
        `| ${r.family} | \`${r.device}\` | ${r.variant} | ${r.note ? `*${r.note}*` : r.wrote} | ` +
            `${r.note ? "--" : r.builds ? "yes" : `no -- \`${(r.buildErrors ?? ["?"])[0]}\``} |`,
    );
}
console.log(`
No addresses are written here on purpose. The GUI-made template carries
\`SFRAddress = "ADCR - 0x000fff1e"\` and \`RAM_address = "0Xffed0"\`, which are
values for one part; copying them to another would be accepted, would compile,
and would point the transfer somewhere else -- the same shape as a trigger-source
index meaning a different source on a different device.

So if the smallest variant generates a real driver, a tool can write it for any
family. If it does not, DMAC needs the caller to say where the transfer goes,
and the tool should ask rather than invent.`);
