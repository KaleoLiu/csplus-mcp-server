/**
 * Switch a peripheral on through its control, then generate, then build.
 *
 * The companion script (verify-peripherals.mjs) sets <SETTING> values and gets
 * five of thirteen peripherals working. The rest resist, and not for want of a
 * better guess: the macro holding a peripheral's settings is a WinForms
 * UserControl, so the switch is a radio button or a check box and no string
 * ever reaches it. GetSetting pushes stored values into those controls,
 * SaveSetting reads them back, and a value matching no item is dropped in
 * silence -- which is the whole of rule 1.2d.
 *
 * Three things had to be right before any of this produced a compiling project:
 *
 *   1. Clear the sibling radio by hand. WinForms only enforces mutual exclusion
 *      once a control has a window handle and these never get one; measured on a
 *      clean project, checking rdoUsed leaves rdoUnused checked as well and
 *      SaveSetting throws "an item with the same key has already been added".
 *      (Measured once, on a clean project. The same sequence inside this script
 *      has also completed with nothing to clear and no throw -- so the trigger
 *      is not fully pinned down, and the clearing stays in as insurance.)
 *
 *   2. Match on the control's Text, not its name. rdoUsed, rdoPclEnable and
 *      rdoEnable are three names for one idea and all three read "Used".
 *
 *   3. Give the peripheral a clock that exists. IT and RTC run from the
 *      sub-clock, and CS+ defaults the RTC/IT clock to fSUB while leaving the
 *      sub-clock oscillator stopped -- so it generates
 *      `OSMC = _00_CGC_RTC_CLK_FSUB` against a header of its own making that
 *      defines only _NO and _FIL. That does not compile and nothing warns.
 *      Selecting "15 (fIL)" makes the two agree.
 *
 *   node tools/device-survey/verify-peripherals-controls.mjs [device]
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
const WORK = process.env.WORK_DIR ?? join(tmpdir(), "csplus-periph-controls");
const DEVICE = process.argv[2] ?? "R5F104AA";
/* Comma-separated, to measure newly identified peripherals without redoing all. */
const ONLY = (process.env.ONLY_PERIPHERALS ?? "").split(",").map((x) => x.trim()).filter(Boolean);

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

/** Shared preamble: reach the device model and walk its control tree. */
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
out = {"safe": SAFE, "checked": [], "cleared": [], "saved": False, "error": None,
       "controlCount": 0}
if not SAFE:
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

    Walks Parent.Controls rather than keying groups by id(Parent): every
    attribute access returns a fresh wrapper with its own id, so an id-keyed
    version silently cleared nothing.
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
        out["cleared"].append(str(sib.Name) + " (" + str(sib.Text) + ")")


for mc in macros:
    if mc is None:
        continue
    api("GetSetting", [mc])
    found = []
    walk(mc, "RadioButton", 0, found)
    out["controlCount"] = out["controlCount"] + len(found)
    for r in found:
        # A named control where the label cannot tell two apart: DAC carries two
        # Used/Unused pairs, its own and the ANO0 pin's.
        if ARGS["control"]:
            if str(r.Name) != ARGS["control"]:
                continue
        elif str(r.Text).strip().lower() not in wanted:
            continue
        # PORT offers this per pin; one pin is enough to prove the mechanism.
        if ARGS["firstOnly"] and done[0]:
            continue
        r.Checked = True
        clear_siblings(r)
        done[0] = True
        out["checked"].append(str(mc.MacroName) + "." + str(r.Name) + " (" + str(r.Text) + ")")

# INTC has no radios at all -- each interrupt is a check box. Only where the
# caller has said so: a blanket fallback picked "Chain transfer" for DTC and
# "A/D conversion starts" for ELC, neither of which is what puts them in use.
if not out["checked"] and ARGS["allowCheckbox"]:
    for mc in macros:
        if mc is None:
            continue
        boxes = []
        walk(mc, "CheckBox", 0, boxes)
        for b in boxes:
            if not b.Checked:
                b.Checked = True
                out["checked"].append(str(mc.MacroName) + "." + str(b.Name) + " (" + str(b.Text) + ")")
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

mod = dev.ModuleList[ARGS["module"]]
api("GetModuleMacros", [mod])
mc = mod.ActiveMacro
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
    const summary = await tool("codegen/csplus-peripheral-settings", { projectPath: project });
    const outcome = await new ScriptRunner(config).run({
        projectPath: project,
        body,
        args: {
            csRoot,
            generate: false,
            expectMcu: DEVICE,
            expectFamily: summary.payload?.deviceFamily,
            wantText: [],
            control: null,
            firstOnly: false,
            allowCheckbox: false,
            ...extra,
        },
    });
    return outcome.ok ? outcome.data : { error: outcome.error?.split("\n").pop() };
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

/**
 * Only the initialisation function, and only in a driver a bare project does
 * not already generate. Both halves were learned the hard way: crediting any
 * driver let CGC pass five peripherals, and crediting any function let
 * R_SAU0_Set_SnoozeOn -- which writes a register whatever the configuration
 * says -- pass two more.
 */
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

const makeProject = async (dir) => {
    mkdirSync(dir, { recursive: true });
    const project = join(dir, `${DEVICE}.mtpj`);
    await tool("project/csplus-create-project", {
        path: project,
        device: DEVICE,
        hostProject: HOST,
        compiler: "CC_RL",
        kind: "Application",
        withCodeGenerator: true,
    });
    return project;
};

rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

const baseDir = join(WORK, "_base");
const baseProject = await makeProject(baseDir);
await tool("codegen/csplus-generate-code", { projectPath: baseProject });
const baseline = new Set(driversIn(baseDir).map((f) => f.toLowerCase()));
console.error(`baseline drivers: ${[...baseline].join(" ")}`);

const listed = await tool("codegen/csplus-peripheral-settings", { projectPath: baseProject });
const names = (listed.payload?.peripherals ?? []).map((p) => p.name);

/**
 * The control that puts each peripheral in use, named rather than guessed.
 *
 * An earlier version took the first radio whose label read "Used". On the
 * peripherals with one such radio that is right, and on the others it is
 * quietly wrong: for CGC it selected the clock *monitor*, which pulls in the
 * flash data library and fails to build for want of pfdl.h -- an answer that
 * looks like a result. Where the switch has not been identified this now says
 * so instead.
 *
 * `firstOnly` is for PORT, which offers the choice once per pin.
 */
const SWITCH = {
    ADC: { text: ["used"] },
    RTC: { text: ["used"] },
    IT: { text: ["used"] },
    PCLBUZ: { text: ["used"] },
    LVD: { text: ["used"] },
    PGA: { text: ["used"] },
    LCD: { text: ["used"] },
    PORT: { text: ["out"], firstOnly: true },
    INTC: { checkbox: true },
    /*
     * DAC carries two Used/Unused pairs -- its own and the ANO0 pin's -- so the
     * label is not enough to tell them apart and the control is named instead.
     */
    DAC: { control: "rdoEnable" },
    /*
     * COMP's chkUseComparator0..5 all ship checked, which reads as "already on"
     * and is not: R_COMP_Create stayed empty. The switch is the usual
     * Used/Unused pair further down its 55 controls.
     */
    COMP: { text: ["used"] },
};

const rows = [];
for (const name of names) {
    if (ONLY.length && !ONLY.includes(name)) continue;
    const dir = join(WORK, name);
    const project = await makeProject(dir);
    const row = { name };
    console.error(`\n--- ${name}`);

    await tool("codegen/csplus-enable-peripheral", { projectPath: project, peripherals: [name] });

    /* Make the clock configuration self-consistent before anything reads it. */
    await tool("codegen/csplus-set-peripheral-config", {
        projectPath: project,
        settings: { "CGC.SubClock": "used" },
    });
    await runScript(project, SET_COMBO_BODY, {
        module: "CGC",
        control: "cmbRTCclock",
        want: "15 (fIL)",
    });

    const plan = SWITCH[name];
    row.checked = [];
    if (!plan) {
        /* CGC and WDT are on from the start; the rest simply are not solved. */
        row.skipped = baseline.has(`r_cg_${name.toLowerCase()}.c`)
            ? "generated by a bare project"
            : "switch not identified";
        console.error(`    skipped -- ${row.skipped}`);
    } else {
        const flipped = plan.nothing
            ? { checked: ["(on by default -- nothing to press)"] }
            : await runScript(project, SWITCH_ON_BODY, {
                  module: name,
                  wantText: plan.text ?? [],
                  control: plan.control ?? null,
                  firstOnly: Boolean(plan.firstOnly),
                  allowCheckbox: Boolean(plan.checkbox),
              });
        row.checked = flipped.checked ?? [];
        row.error = flipped.error;
        console.error(
            `    checked ${row.checked.length}, cleared ${(flipped.cleared ?? []).length}` +
                `${row.error ? `, error: ${row.error}` : ""}`,
        );
    }

    await tool("codegen/csplus-generate-code", { projectPath: project });
    row.driver = drivenNew(dir, baseline);
    await tool("build/csplus-build", { projectPath: project });
    row.builds = existsSync(join(dir, "DefaultBuild", `${DEVICE}.abs`));
    console.error(`    driver: ${row.driver ?? "none"}   builds: ${row.builds}`);
    rows.push(row);
}

const passed = rows.filter((r) => r.driver && r.builds).length;
console.log("# Peripherals switched on through their controls\n");
console.log(
    `${passed} of ${rows.length} peripherals on ${DEVICE} were put in use without a GUI,\n` +
        "generated a driver whose `R_*_Create` writes registers, and compiled to an `.abs`.\n",
);
console.log("| Peripheral | Switched on by | Driver writes registers | Builds |");
console.log("|---|---|---|---|");
for (const r of rows) {
    const via = r.skipped
        ? `-- ${r.skipped}`
        : r.checked.length
          ? `\`${r.checked[0]}\``
          : "control not found";
    console.log(
        `| ${r.name} | ${via} | ${r.driver ? `yes (\`${r.driver}\`)` : "no"} | ${r.builds ? "yes" : "no"} |`,
    );
}
console.log(`
Rows marked *generated by a bare project* are CGC and WDT: they are the
baseline this table subtracts, so there is nothing left to attribute to them.
Both were already carried end to end by the settings route.

LVD writes nothing in \`R_LVD_Create\` by design -- on RL78 the voltage detector
is configured by an option byte, so its "no" is the column being unable to see
it rather than a failure.

TAU and Serial are unresolved. Their macros expose no input controls at all, so
the channel-function selection that puts them in use lives somewhere this script
does not reach. Enabling the whole module is also too coarse for them: it turns
on every function of every macro, and UART0, CSI00 and IIC00 share one interrupt
vector on RL78.`);
