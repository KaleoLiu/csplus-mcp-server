/**
 * Does the control route work on families other than the G14?
 *
 * Everything measured so far about switching a peripheral on -- the radio that
 * holds no string, the sibling that must be cleared by hand, the RTC clock that
 * defaults to an oscillator CS+ leaves stopped -- came from one part. A mechanism
 * proven on one family is a mechanism proven on one family, and this project has
 * already been caught three times assuming one family's shape was a rule.
 *
 * So: every family the Code Generator covers, crossed with the peripherals whose
 * switch has been identified, taken as far as an .abs.
 *
 * Nothing here touches hardware. Projects are created, generated and built; no
 * emulator, no debug session, no flash.
 *
 * Results are appended to a JSONL file as each row completes, so an interrupted
 * run keeps everything it had already measured.
 *
 *   node tools/device-survey/verify-peripherals-families.mjs [--out FILE] [--hours N]
 */
import { defaultHostProject } from "./host-project.mjs";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = pathToFileURL(join(HERE, "..", "..", "/")).href;
const HOST =
    process.env.HOST_PROJECT ??
    defaultHostProject();
const WORK = process.env.WORK_DIR ?? join(tmpdir(), "csplus-family-peripherals");

const argv = process.argv.slice(2);
const argOf = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i === -1 ? fallback : argv[i + 1];
};
const OUT = argOf("--out", join(WORK, "results.jsonl"));
/* Comma-separated part numbers, to re-measure a subset without redoing all 84. */
const ONLY = (argOf("--only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
/* A ceiling, not a schedule: the run stops cleanly rather than being killed. */
const DEADLINE = Date.now() + Number(argOf("--hours", "7")) * 3600 * 1000;

/**
 * One part per family stem the Code Generator covers, from the device survey.
 * Two stems each for G13 and G12 -- a family can span more than one, and the
 * stems are what CS+ groups by.
 */
const FAMILIES = [
    ["R5F1006A", "RL78/G13"],
    ["R5F1016A", "RL78/G13 (second stem)"],
    ["R5F10266", "RL78/G12"],
    ["R5F10366", "RL78/G12 (second stem)"],
    ["R5F104AA", "RL78/G14"],
    ["R5F1076C", "RL78/I1A"],
    ["R5F10968", "RL78/F12"],
    ["R5F10A6A", "RL78/F13"],
    ["R5F10BAC", "RL78/F13 (second stem)"],
    ["R5F10E8A", "RL78/G1A"],
    ["R5F10PAD", "RL78/F14"],
    ["R5F10RB8", "RL78/L12"],
    ["R5F113PG", "RL78/F15"],
    ["R5F140FK", "RL78/G13A"],
];

/**
 * The switch for each peripheral, named rather than guessed.
 *
 * Guessing "the first radio labelled Used" picked the clock monitor on CGC,
 * which pulls in the flash data library and fails to build; the check box
 * fallback picked "Chain transfer" on DTC. Both already worked by the settings
 * route, so the guess broke what was working.
 *
 * `settings` is the route that needs no control at all. Which key that is
 * differs by family -- ADC is AD_convertion here, ADC_USED + ADC_UNUSE there --
 * so the candidates are tried and the engine's round-trip decides.
 */
const PERIPHERALS = [
    /*
     * Each entry is a whole group applied in one call, not a list of
     * alternatives tried one at a time. On F12, F13, F14, F15, G1A and L12 the
     * ADC needs the pair -- ADC_USED together with its mutually exclusive
     * ADC_UNUSE(D) -- and an earlier version stopped at the first value the
     * engine kept, set half of it, and reported seven families as unable to
     * configure their ADC. Note the third group: no D. That is the spelling on
     * L12, F12 and G1A.
     */
    {
        name: "ADC",
        settingGroups: [
            { AD_convertion: "used" },
            { ADC_USED: "true", ADC_UNUSED: "false" },
            { ADC_USED: "true", ADC_UNUSE: "false" },
        ],
    },
    { name: "IT", text: ["used"] },
    { name: "RTC", text: ["used"] },
    { name: "PCLBUZ", text: ["used"] },
    { name: "PORT", text: ["out"], firstOnly: true },
    { name: "INTC", checkbox: true },
];

const { loadConfig } = await import(`${REPO}dist/config/config.js`);
const { ScriptRunner } = await import(`${REPO}dist/core/script-runner.js`);
const { CODEGEN_BOOTSTRAP } = await import(`${REPO}dist/scripts/codegen-script.js`);
const { resolveInstallation } = await import(`${REPO}dist/utils/path-resolver.js`);

const config = loadConfig();
const csRoot = resolveInstallation(config, undefined).basePath;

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

const PRELUDE = `
prj = STATE["prj"]
dev = CPProjectManager.Instance.ProjectMap[prj].Device
DT = clr.GetClrType(DeviceTC)
ANY2 = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static


def api(name, args):
    for m in DT.GetMethods(ANY2):
        if m.Name == name and m.GetParameters().Length == len(args):
            return m.Invoke(dev, System.Array[System.Object](list(args)))
    raise Exception("no overload for %s" % name)


def walk(ctrl, kind, depth, acc):
    if depth > 10:
        return
    for child in ctrl.Controls:
        if kind is None or str(child.GetType().Name) == kind:
            acc.append(child)
        walk(child, kind, depth + 1, acc)


def persist(mod, macros):
    for mc in macros:
        if mc is not None:
            api("SaveSetting", [mc])
    api("SaveModule", [mod, True])
    project.Save()
`;

const SWITCH_ON_BODY = `${CODEGEN_BOOTSTRAP}${PRELUDE}
out = {"safe": SAFE, "checked": [], "cleared": [], "saved": False, "error": None}
if not SAFE:
    return out

if not dev.ModuleList.ContainsKey(ARGS["module"]):
    out["error"] = "this family has no such peripheral"
    return out

mod = dev.ModuleList[ARGS["module"]]
api("GetModuleMacros", [mod])

macros = []
try:
    for key in mod.MacroList.Keys:
        macros.append(mod.MacroList[key])
except Exception:
    macros = [mod.ActiveMacro]

wanted = [w.lower() for w in ARGS["wantText"]]
done = [False]


def clear_siblings(target):
    """Uncheck the other radios sharing this one's parent.

    WinForms applies mutual exclusion only once a control has a window handle,
    and these never get one. Walks Parent.Controls rather than keying groups by
    id(Parent): each attribute access returns a fresh wrapper with its own id,
    so an id-keyed version silently cleared nothing.
    """
    parent = target.Parent
    if parent is None:
        return
    for sib in parent.Controls:
        if str(sib.GetType().Name) != "RadioButton":
            continue
        if str(sib.Name) == str(target.Name) or not sib.Checked:
            continue
        sib.Checked = False
        out["cleared"].append(str(sib.Name))


for mc in macros:
    if mc is None:
        continue
    api("GetSetting", [mc])
    found = []
    walk(mc, "RadioButton", 0, found)
    for r in found:
        if str(r.Text).strip().lower() not in wanted:
            continue
        if ARGS["firstOnly"] and done[0]:
            continue
        r.Checked = True
        clear_siblings(r)
        done[0] = True
        out["checked"].append(str(mc.MacroName) + "." + str(r.Name))

if not out["checked"] and ARGS["allowCheckbox"]:
    for mc in macros:
        if mc is None:
            continue
        boxes = []
        walk(mc, "CheckBox", 0, boxes)
        for b in boxes:
            if not b.Checked:
                b.Checked = True
                out["checked"].append(str(mc.MacroName) + "." + str(b.Name))
                break
        if out["checked"]:
            break

try:
    persist(mod, macros)
    out["saved"] = True
except Exception:
    out["error"] = traceback.format_exc().splitlines()[-1][:200]

return out
`;

const SET_COMBO_BODY = `${CODEGEN_BOOTSTRAP}${PRELUDE}
out = {"safe": SAFE, "before": None, "after": None, "saved": False, "error": None}
if not SAFE:
    return out

if not dev.ModuleList.ContainsKey(ARGS["module"]):
    out["error"] = "no such peripheral"
    return out

mod = dev.ModuleList[ARGS["module"]]
api("GetModuleMacros", [mod])
mc = mod.ActiveMacro
if mc is None:
    out["error"] = "no active macro"
    return out
api("GetSetting", [mc])

acc = []
walk(mc, "ComboBox", 0, acc)
target = None
for c in acc:
    if str(c.Name) == ARGS["control"]:
        target = c
        break
if target is None:
    out["error"] = "control not found"
    return out

out["before"] = str(target.Text)
for i in range(target.Items.Count):
    if str(target.Items[i]).strip() == ARGS["want"].strip():
        target.SelectedIndex = i
        break
out["after"] = str(target.Text)

try:
    persist(mod, [mc])
    out["saved"] = True
except Exception:
    out["error"] = traceback.format_exc().splitlines()[-1][:200]

return out
`;

const runScript = async (project, body, extra) => {
    try {
        const summary = await tool("codegen/csplus-peripheral-settings", { projectPath: project });
        const outcome = await new ScriptRunner(config).run({
            projectPath: project,
            body,
            args: {
                csRoot,
                generate: false,
                expectMcu: extra.expectMcu,
                expectFamily: summary.payload?.deviceFamily,
                wantText: [],
                firstOnly: false,
                allowCheckbox: false,
                ...extra,
            },
        });
        return outcome.ok ? outcome.data : { error: String(outcome.error).split("\n").pop() };
    } catch (err) {
        return { error: err instanceof Error ? err.message.slice(0, 200) : String(err) };
    }
};

const driversIn = (dir) =>
    readdirSync(dir).filter((f) => /^r_cg_\w+\.c$/i.test(f) && !/_user|main|systeminit/i.test(f));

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

/** Only R_*_Create, and only in a driver a bare project does not generate. */
const drivenNew = (dir, baseline) => {
    for (const f of driversIn(dir)) {
        if (baseline.has(f.toLowerCase())) continue;
        const code = readFileSync(join(dir, f), "utf8");
        for (const m of code.matchAll(/void\s+(R_\w+_Create)\(void\)/g)) {
            const body = bodyOf(code, m[1]);
            if (body && /^\s*\w+\s*(\.\w+|\[\d+\])?\s*(\|=|&=|=)[^=]/m.test(body)) {
                return `${f}#${m[1]}`;
            }
        }
    }
    return null;
};

const makeProject = async (dir, device) => {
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
    return { project, attached: created.payload?.codeGenerator?.attached === true };
};

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const say = (line) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

const rows = [];
const record = (row) => {
    rows.push(row);
    appendFileSync(OUT, `${JSON.stringify(row)}\n`, "utf8");
};

outer: for (const [device, family] of FAMILIES) {
    if (ONLY.length && !ONLY.includes(device)) continue;
    say(`=== ${family}  ${device}`);
    const baseDir = join(WORK, device, "_base");
    const base = await makeProject(baseDir, device);
    if (!base.attached) {
        say("  no Code Generator; skipping the family");
        record({ family, device, peripheral: null, note: "no code generator" });
        continue;
    }
    await tool("codegen/csplus-generate-code", { projectPath: base.project });
    const baseline = new Set(driversIn(baseDir).map((f) => f.toLowerCase()));

    /* What this family actually has, read from the project rather than inferred. */
    const listed = await tool("codegen/csplus-peripheral-settings", { projectPath: base.project });
    const carried = new Set(
        (listed.payload?.peripherals ?? []).map((p) => String(p.name).toUpperCase()),
    );
    say(`  modules: ${[...carried].join(" ")}`);

    for (const spec of PERIPHERALS) {
        if (Date.now() > DEADLINE) {
            say("deadline reached; stopping cleanly");
            break outer;
        }
        const row = { family, device, peripheral: spec.name, switchedBy: null, driver: null, builds: false, note: null };
        try {
            const dir = join(WORK, device, spec.name);
            const { project, attached } = await makeProject(dir, device);
            if (!attached) {
                row.note = "code generator not attached";
                record(row);
                continue;
            }

            /*
             * Absence is decided from the module list, which is a parse of the
             * .mtpj and needs no CS+. An earlier version inferred it from the
             * enable failing, and reported six peripherals as absent that the
             * family plainly carries -- PORT and INTC across the F series, where
             * the enable stalls for three and a half minutes and then fails.
             * That is the wrong direction to be wrong in: a failure gets
             * investigated, a "not applicable" gets skipped.
             */
            if (!carried.has(spec.name.toUpperCase())) {
                row.note = "this family does not carry this peripheral";
                record(row);
                say(`  ${spec.name}: absent (not in the module list)`);
                continue;
            }

            const enabled = await tool("codegen/csplus-enable-peripheral", {
                projectPath: project,
                peripherals: [spec.name],
            });
            if (!enabled.ok) {
                row.note = `enable failed: ${enabled.text.split("\n")[0].slice(0, 160)}`;
                record(row);
                say(`  ${spec.name}: enable FAILED -- ${row.note}`);
                continue;
            }

            /*
             * IT and RTC run from the sub-clock, and CS+ defaults their clock to
             * fSUB while leaving the oscillator stopped -- it then generates
             * OSMC = _00_CGC_RTC_CLK_FSUB against a header defining only _NO and
             * _FIL, which does not compile and warns about nothing.
             */
            if (spec.name === "IT" || spec.name === "RTC") {
                await tool("codegen/csplus-set-peripheral-config", {
                    projectPath: project,
                    settings: { "CGC.SubClock": "used" },
                });
                await runScript(project, SET_COMBO_BODY, {
                    expectMcu: device,
                    module: "CGC",
                    control: "cmbRTCclock",
                    want: "15 (fIL)",
                });
            }

            if (spec.settingGroups) {
                for (const group of spec.settingGroups) {
                    const settings = Object.fromEntries(
                        Object.entries(group).map(([k, v]) => [`${spec.name}.${k}`, v]),
                    );
                    const set = await tool("codegen/csplus-set-peripheral-config", {
                        projectPath: project,
                        settings,
                    });
                    /* The round-trip check names any value the engine replaced. */
                    if (set.ok && !/did not accept/i.test(set.text)) {
                        row.switchedBy = Object.entries(group)
                            .map(([k, v]) => `${k} = ${v}`)
                            .join(" + ");
                        break;
                    }
                }
            } else {
                const flipped = await runScript(project, SWITCH_ON_BODY, {
                    expectMcu: device,
                    module: spec.name,
                    wantText: spec.text ?? [],
                    firstOnly: Boolean(spec.firstOnly),
                    allowCheckbox: Boolean(spec.checkbox),
                });
                row.switchedBy = flipped.checked?.[0] ?? null;
                if (flipped.error) row.note = flipped.error;
            }

            await tool("codegen/csplus-generate-code", { projectPath: project });
            row.driver = drivenNew(dir, baseline);

            const build = await tool("build/csplus-build", { projectPath: project });
            /* Never from the build's own verdict -- CS+ exits 0 either way. §1.1 */
            row.builds = existsSync(join(dir, "DefaultBuild", `${device}.abs`));
            if (!row.builds) {
                /* Without this every failure costs a separate investigation. */
                const diag = build.text.split("--- Diagnostics ---")[1] ?? build.text;
                row.buildErrors = diag
                    .split("\n")
                    .map((l) => l.trim())
                    .filter((l) => /error|warning/i.test(l))
                    .slice(0, 4);
            }
            say(
                `  ${spec.name}: switch=${row.switchedBy ?? "none"} driver=${row.driver ? "yes" : "no"} ` +
                    `builds=${row.builds}${row.buildErrors ? ` -- ${row.buildErrors[0]}` : ""}`,
            );
        } catch (err) {
            row.note = err instanceof Error ? err.message.slice(0, 200) : String(err);
            say(`  ${spec.name}: threw -- ${row.note}`);
        }
        record(row);
    }
}

const done = rows.filter((r) => r.peripheral);
const passed = done.filter((r) => r.driver && r.builds).length;
console.log("# The control route across RL78 families\n");
console.log(
    `${passed} of ${done.length} family/peripheral pairs were switched on with no GUI,\n` +
        "generated a driver whose `R_*_Create` writes registers, and compiled to an `.abs`.\n",
);
console.log("| Family | Part | Peripheral | Switched on by | Driver | Builds |");
console.log("|---|---|---|---|---|---|");
for (const r of done) {
    console.log(
        `| ${r.family} | \`${r.device}\` | ${r.peripheral} | ${r.switchedBy ? `\`${r.switchedBy}\`` : (r.note ?? "none")} | ` +
            `${r.driver ? `yes (\`${r.driver}\`)` : "no"} | ${r.builds ? "yes" : "no"} |`,
    );
}
console.log(`
No hardware was involved: every row is create, generate and build.

A "no" in the driver column is not always the peripheral. LVD-style peripherals
configure through an option byte and legitimately leave R_*_Create empty, and a
family that does not carry a peripheral at all is reported in the note instead.`);
