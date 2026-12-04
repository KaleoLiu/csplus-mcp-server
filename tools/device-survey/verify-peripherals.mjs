/**
 * Beyond the ADC: does every peripheral the Code Generator offers configure,
 * generate and compile?
 *
 * The ADC was carried end to end, but one peripheral is one peripheral. The
 * sweep that came before this one found the shape: enabling a peripheral writes
 * its settings block and produces a driver, while leaving the Create function
 * empty -- what fills it is the setting that puts the peripheral in use, and
 * that setting is named differently in every single one. RTC says
 * RTC_mode="not use", LVD says Operation="unused", IT says Operation="disable",
 * Serial and TAU use a numeric channel-function code.
 *
 * So nothing here assumes a name or a value. Candidates are tried and the
 * engine's round-trip decides: csplus_set_peripheral_config reports the value
 * that survived, so a wrong guess is visible rather than silent. Where no
 * candidate sticks the row says so -- an undiscovered value is a gap in this
 * script, and reporting it as a pass would be the lie worth avoiding.
 *
 * One project per peripheral. Enabling all thirteen at once builds two drivers
 * onto interrupt vector 0x1e and the link fails -- a real conflict a person
 * would hit in the GUI too, not something to work around here.
 *
 *   node tools/device-survey/verify-peripherals.mjs [device]
 */
import { defaultHostProject } from "./host-project.mjs";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;
const HOST =
    process.env.HOST_PROJECT ??
    defaultHostProject();
const WORK = process.env.WORK_DIR ?? join(tmpdir(), "csplus-periph-verify");

const DEVICE = process.argv[2] ?? "R5F104AA";

/**
 * What to try, by the value the setting already holds. The key is found by
 * asking the project, never hard-coded; only the vocabulary is listed here.
 */
const CANDIDATES = {
    "not use": ["use"],
    unused: ["used", "use"],
    unuse: ["used", "use"],
    disable: ["enable"],
    disabled: ["enabled", "enable"],
    false: ["true"],
    "0": ["1"],
    "-1": ["0", "1"],
};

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

/* A register write inside the function body, so one elsewhere in the file does not count. */
const bodyOf = (code, fn) => {
    const at = code.indexOf(`${fn}(void)`);
    if (at < 0) return null;
    const open = code.indexOf("{", at);
    if (open < 0) return null;
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === "{") depth++;
        else if (code[i] === "}" && --depth === 0) return code.slice(open + 1, i);
    }
    return null;
};

const driversIn = (dir) =>
    readdirSync(dir).filter((f) => /^r_cg_\w+\.c$/i.test(f) && !/_user|main|systeminit/i.test(f));

/**
 * Which driver belongs to the peripheral under test.
 *
 * Not by name: the module is called IT and its driver is r_cg_it.c, but the
 * engine calls the macro IntervalTM, TAU generates r_cg_timer.c, and Serial
 * generates r_cg_serial.c from a macro called Sau. Matching those up by hand is
 * a table that would rot.
 *
 * So subtract a baseline instead. A project with nothing enabled still
 * generates CGC and WDT, and it was those two that the first version of this
 * script kept finding -- five peripherals were reported as driving registers on
 * the strength of r_cg_cgc.c. Whatever is present here and absent there belongs
 * to this peripheral, whatever anyone decided to call it.
 */
const drivenBy = (dir, file) => {
    const code = readFileSync(join(dir, file), "utf8");
    for (const m of code.matchAll(/void\s+(R_\w+_Create)\(void\)/g)) {
        const body = bodyOf(code, m[1]);
        if (body && /^\s*\w+\s*(\.\w+|\[\d+\])?\s*(\|=|&=|=)[^=]/m.test(body)) {
            return { file, fn: m[1] };
        }
    }
    return null;
};

const writesRegisters = (dir, baseline, name) => {
    for (const f of driversIn(dir)) {
        if (baseline.has(f.toLowerCase())) continue;
        const found = drivenBy(dir, f);
        if (found) return found;
    }
    /*
     * CGC and WDT are themselves the baseline, so nothing is left after the
     * subtraction. Their own file is named after them unambiguously, so for
     * those two -- and only those two -- check it directly.
     */
    const own = driversIn(dir).find((f) => f.toLowerCase() === `r_cg_${name.toLowerCase()}.c`);
    return own ? drivenBy(dir, own) : null;
};

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

/* One project just to ask what this part offers. */
const probeDir = join(WORK, "_probe");
mkdirSync(probeDir, { recursive: true });
const probe = join(probeDir, `${DEVICE}.mtpj`);
await tool("project/csplus-create-project", {
    path: probe,
    device: DEVICE,
    hostProject: HOST,
    compiler: "CC_RL",
    kind: "Application",
    withCodeGenerator: true,
});
const listed = await tool("codegen/csplus-peripheral-settings", { projectPath: probe });
const names = (listed.payload?.peripherals ?? []).map((p) => p.name);
console.error(`${DEVICE}: ${names.length} peripherals -- ${names.join(" ")}`);

/* What generation produces with nothing enabled, so it can be subtracted. */
await tool("codegen/csplus-generate-code", { projectPath: probe });
const baseline = new Set(driversIn(probeDir).map((f) => f.toLowerCase()));
console.error(`baseline drivers (nothing enabled): ${[...baseline].join(" ")}`);

const rows = [];

for (const name of names) {
    const dir = join(WORK, name);
    mkdirSync(dir, { recursive: true });
    const project = join(dir, `${DEVICE}.mtpj`);
    const row = { name, key: null, value: null, drives: false, builds: false, note: "" };
    console.error(`\n--- ${name}`);

    const created = await tool("project/csplus-create-project", {
        path: project,
        device: DEVICE,
        hostProject: HOST,
        compiler: "CC_RL",
        kind: "Application",
        withCodeGenerator: true,
    });
    if (!created.payload?.codeGenerator?.attached) {
        row.note = "no Code Generator";
        rows.push(row);
        continue;
    }

    await tool("codegen/csplus-enable-peripheral", { projectPath: project, peripherals: [name] });

    const detail = await tool("codegen/csplus-peripheral-settings", { projectPath: project, peripheral: name });
    const settings = detail.payload?.settings ?? {};
    const state = (listed.payload?.peripherals ?? []).find((p) => p.name === name)?.state;

    /* CGC and WDT are configured from the start; nothing to switch on. */
    if (state === "configured") {
        row.key = "(on by default)";
        row.value = "--";
    } else {
        /*
         * Keys that could plausibly put the peripheral in use, most specific
         * first. Everything is tried against the engine rather than trusted.
         */
        const ranked = Object.keys(settings).sort((a, b) => {
            const score = (k) =>
                (/(^|\.)(operation|mode|use|used|convertion|channelfunction|channel_function)/i.test(k) ? 0 : 1) +
                (k.includes(".") ? 0.5 : 0);
            return score(a) - score(b);
        });

        for (const key of ranked.slice(0, 6)) {
            const current = String(settings[key]).toLowerCase();
            for (const value of CANDIDATES[current] ?? []) {
                const set = await tool("codegen/csplus-set-peripheral-config", {
                    projectPath: project,
                    settings: { [`${name}.${key}`]: value },
                });
                const back = await tool("codegen/csplus-peripheral-settings", {
                    projectPath: project,
                    peripheral: name,
                });
                const now = String(back.payload?.settings?.[key] ?? "").toLowerCase();
                if (set.ok && now === value.toLowerCase()) {
                    row.key = key;
                    row.value = value;
                    break;
                }
            }
            if (row.key) break;
        }
    }

    /*
     * Generate either way. "No in-use value found" is a statement about this
     * script's vocabulary, not about the peripheral, and skipping generation
     * here would leave the more interesting question -- whether enabling alone
     * is enough -- unasked.
     */
    if (row.key) {
        console.error(`    in use via ${row.key} = ${row.value}`);
    } else {
        row.note = "no in-use value found";
        console.error("    in-use value not discovered; generating anyway");
    }

    const gen = await tool("codegen/csplus-generate-code", { projectPath: project });
    if (!gen.ok) {
        row.note = "generate failed";
        rows.push(row);
        continue;
    }

    const drove = writesRegisters(dir, baseline, name);
    row.drives = Boolean(drove);
    row.driver = drove ? `${drove.file}#${drove.fn}` : null;

    const build = await tool("build/csplus-build", { projectPath: project });
    /* Not from the build's own verdict -- CS+ exits 0 either way. See rule 1.1. */
    row.builds = existsSync(join(dir, "DefaultBuild", `${DEVICE}.abs`));
    if (!row.builds) {
        const codes = (build.payload?.errors ?? []).map((e) => (typeof e === "string" ? e : (e.code ?? "")));
        row.buildNote = codes.length ? codes.join(" ") : "no artifact";
    }
    console.error(`    drives: ${row.drives}  builds: ${row.builds} ${row.buildNote ?? ""}`);
    rows.push(row);
}

const ok = rows.filter((r) => r.drives && r.builds).length;
console.log("# Every peripheral, not just the ADC\n");
console.log(
    `${ok} of ${rows.length} peripherals on ${DEVICE} generated a driver that writes registers\n` +
        "and compiled to an `.abs`.\n",
);
console.log(
    "`Driver writes registers` ignores every driver a bare project already generates,\n" +
        "so a peripheral cannot pass on the strength of CGC's or WDT's output -- which is\n" +
        "exactly what the first version of this table did, crediting five peripherals with\n" +
        "`r_cg_cgc.c`.\n",
);
console.log("| Peripheral | Put in use by | Driver writes registers | Builds |");
console.log("|---|---|---|---|");
for (const r of rows) {
    const via = r.key
        ? `\`${r.key}\`${r.value === "--" ? "" : ` = \`${r.value}\``}`
        : "not found by this script";
    console.log(
        `| ${r.name} | ${via} | ${r.drives ? `yes (\`${r.driver}\`)` : "no"} | ` +
            `${r.builds ? "yes" : `no (${r.buildNote})`} |`,
    );
}

console.log(`
Read a "no" in the last two columns as "this script could not switch it on",
which is a statement about the script. Two of them are known to be exactly that:

* **LVD** configures through an option byte, not a runtime register, so an empty
  \`R_LVD_Create\` is correct output and the register column cannot see it.
* **Serial** and **TAU** own several macros each, and enabling the module turns
  on every function of all of them -- UART0, CSI00 and IIC00 together, which are
  one interrupt vector on RL78. The link error is the toolchain being right.

Why the remaining ones resist is written up beneath this table in
docs/rl78-peripherals-verified.md, together with the control dumps it rests on.

WARNING: that write-up is maintained by hand. Redirecting this script over the
same file replaces it with the table alone.`);
