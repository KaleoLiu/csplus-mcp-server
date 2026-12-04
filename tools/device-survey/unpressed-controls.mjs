/**
 * Which controls does the matrix never press?
 *
 * LVD is why this exists. It was switched on with rdoEnable and left there, so
 * it stayed in reset-only mode, generated an R_LVD_Create with an empty body,
 * and fourteen rows were written up as a blind spot in the driver column --
 * "low-voltage detection is an option byte, so of course there is no driver".
 * There were three mode radios sitting unpressed next to the switch, and two of
 * them make it write registers. The story was plausible, fitted the evidence,
 * and was never tested against pressing the next control.
 *
 * Nothing about that was specific to LVD. Any peripheral whose switch is one
 * control and whose *mode* is another can be half-configured the same way, and
 * the result builds cleanly. So this reads every control on every peripheral on
 * every family, and lists the ones the matrix's SWITCH table does not touch.
 *
 * It does not decide which of them matter -- an unpressed control may be a mode
 * selector or may be a detail nobody needs. It produces the list a person then
 * reads, which is the part that cannot be automated honestly: "this radio looks
 * important" is a judgement, and a rule that guesses it would be the
 * "first unchecked box" heuristic that pressed INTC's timer-restart on an I1A.
 *
 * One CS+ session per family, all peripherals in one call, so about fifteen
 * minutes for the fourteen.
 *
 *   node tools/device-survey/unpressed-controls.mjs [--out FILE]
 */
import { defaultHostProject } from "./host-project.mjs";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;
const HOST =
    process.env.HOST_PROJECT ??
    defaultHostProject();
const WORK = process.env.WORK_DIR ?? join(tmpdir(), "csplus-unpressed");

const argv = process.argv.slice(2);
const argOf = (flag, fallback) => {
    const i = argv.indexOf(flag);
    if (i === -1) return fallback;
    const value = argv[i + 1];
    // Without this, `--out` typed last yields undefined, nothing fails at startup,
    // and the run dies in appendFileSync after the first family -- results
    // obtained and thrown away.
    if (value === undefined || value.startsWith("--")) {
        console.error(`${flag} needs a value`);
        process.exit(2);
    }
    return value;
};
const OUT = argOf("--out", join(WORK, "unpressed.jsonl"));
const ONLY = (argOf("--only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);

const { FAMILIES, SWITCH, PERIPHERALS_BY_FAMILY } = await import("./matrix-plan.mjs");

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

/**
 * Every control name the plan for this peripheral would ever press.
 *
 * Names only. A plan reaching a control by its *label* ("Used") or by an item's
 * text ("UART0") cannot be resolved without the controls in hand, so those are
 * matched against the read controls rather than listed here.
 */
function pressedNames(plan) {
    if (!plan) return { names: new Set(), labels: new Set(), items: new Set() };
    const names = new Set();
    const labels = new Set();
    const items = new Set();
    for (const key of ["control"]) if (plan[key]) names.add(plan[key]);
    for (const key of ["controlAny", "thenControlAny"]) {
        for (const n of plan[key] ?? []) names.add(n);
    }
    if (plan.label) labels.add(plan.label);
    for (const i of plan.listAny ?? []) items.add(i);
    /* settings are written by path, not pressed; record them so a control that
       carries the same name is not reported as untouched. */
    for (const group of plan.settings ?? []) {
        for (const k of Object.keys(group)) names.add(k.split(".").pop());
    }
    return { names, labels, items };
}

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const rows = [];
const record = (row) => {
    rows.push(row);
    appendFileSync(OUT, `${JSON.stringify(row)}\n`, "utf8");
};

for (const [device, family] of FAMILIES) {
    if (ONLY.length && !ONLY.includes(device)) continue;
    const carries = PERIPHERALS_BY_FAMILY[device] ?? [];
    say(`=== ${family}  ${device}  (${carries.length} peripherals)`);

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
        continue;
    }

    /* Controls only exist once the peripheral has a macro, so switch them all
       on first. DMAC has none either way and is not part of this question. */
    const wanted = carries.filter((p) => p.toUpperCase() !== "DMAC");
    /* Both calls are checked. An unchecked failure here is the whole bug this
       script exists to find, wearing a different hat: enabling fails, the controls
       come back empty, every row says "0 untouched", and the table filter at the
       bottom drops them -- so a family that was never measured reads exactly like
       a family with nothing to report. */
    const enabled = await tool("codegen/csplus-enable-peripheral", {
        projectPath: project,
        peripherals: wanted,
        generate: false,
    });
    if (!enabled.ok) {
        say(`  enable failed -- NOT MEASURED: ${enabled.text.slice(0, 120)}`);
        record({ family, device, peripheral: null, failed: "enable", detail: enabled.text });
        continue;
    }

    const read = await tool("codegen/csplus-peripheral-controls", {
        projectPath: project,
        peripherals: wanted,
    });
    if (!read.ok || !read.payload?.peripherals) {
        say(`  controls read failed -- NOT MEASURED: ${read.text.slice(0, 120)}`);
        record({ family, device, peripheral: null, failed: "controls", detail: read.text });
        continue;
    }
    for (const entry of read.payload.peripherals) {
        const plan = SWITCH[entry.name?.toUpperCase()];
        const { names, labels, items } = pressedNames(plan);
        const controls = entry.controls ?? [];
        const untouched = controls.filter((c) => {
            if (names.has(c.name)) return false;
            if (labels.has((c.label ?? "").trim())) return false;
            if ((c.items ?? []).some((i) => items.has(i))) return false;
            return true;
        });
        record({
            family,
            device,
            peripheral: entry.name,
            planned: plan ? Object.keys(plan) : null,
            controls: controls.length,
            untouched: untouched.map((c) => ({
                name: c.name,
                kind: c.kind,
                label: c.label ?? null,
                items: (c.items ?? []).slice(0, 8),
            })),
        });
        if (untouched.length) {
            const radios = untouched.filter((c) => c.kind === "checkable");
            say(
                `  ${String(entry.name).padEnd(8)} ${controls.length} controls, ` +
                    `${untouched.length} never pressed` +
                    `${radios.length ? ` (${radios.length} checkable: ${radios.slice(0, 4).map((c) => c.name).join(" ")})` : ""}`,
            );
        }
    }
}

/*
 * Ranked by the shape LVD had: a peripheral switched on by one control while
 * several checkable ones sit next to it untouched. That is a hint to read, not
 * a verdict -- deciding which of them is a mode is the part left to a person.
 */
console.log("# Controls the matrix never presses\n");
console.log(
    "LVD was configured by pressing its switch and nothing else, which left it in\n" +
        "reset-only mode generating an empty `R_LVD_Create`, and that was written up as a\n" +
        "property of the peripheral rather than of the measurement. This lists where the\n" +
        "same thing could be true.\n",
);
console.log("| Family | Part | Peripheral | Controls | Never pressed | Checkable among them |");
console.log("|---|---|---|---|---|---|");
const notMeasured = rows.filter((r) => r.failed);
for (const r of rows) {
    if (r.failed || !r.untouched.length) continue;
    const checkable = r.untouched.filter((c) => c.kind === "checkable");
    console.log(
        `| ${r.family} | \`${r.device}\` | ${r.peripheral} | ${r.controls} | ${r.untouched.length} | ` +
            `${checkable.map((c) => `\`${c.name}\``).join(" ") || "--"} |`,
    );
}

/* Printed even when empty is deliberate: "no families failed" is a result, and
   its absence is what would let a silent hole pass for a clean sweep. */
console.log(`\n**Not measured: ${notMeasured.length} of ${rows.length} rows.**`);
for (const r of notMeasured) {
    console.log(`- ${r.family} \`${r.device}\` -- ${r.failed} failed`);
}
