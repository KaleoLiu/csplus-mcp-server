/**
 * Headless Code Generator: the bootstrap CS+ skips in console mode, plus the gate
 * that decides whether it is safe to press "generate".
 *
 * WHY A BOOTSTRAP IS NEEDED
 *
 *   CodePartManager.Load() begins with `if (SystemManager.CuiMode) return;`, so
 *   DeviceTC.LoadDevices() never runs under `/ps`. CPProjectManager is then
 *   constructed against an empty device list, its virtual GetPrjectAdapters()
 *   filters out every project kind, and the resulting empty ProjectAdapters list
 *   is cached in the singleton forever. GetTool(project) returns null for
 *   everything, which is what made this look impossible.
 *
 *   Calling LoadDevices() first and re-running GetPrjectAdapters() by reflection
 *   repairs the chain. Everything after that is ordinary public API.
 *
 * WHY THE GATE IS NOT OPTIONAL
 *
 *   Generate() does not fail when the engine has no device attached. It emits
 *   plausible-looking sources built from the wrong register model -- code that
 *   compiles, links, flashes, and then misbehaves on silicon. A silent wrong
 *   answer is far worse than an error, so generation only proceeds when the
 *   engine independently reports the same MCU the project file declares.
 *
 * The gate is evaluated twice on purpose: once here in TypeScript (pure, unit
 * tested, and what the tool reports) and once inside the script immediately
 * before Generate() (the last line of defence, since that is the only place that
 * can actually stop the call). {@link crossCheckGate} asserts the two agreed.
 */

/** Files the RL78 gen-1 Code Generator owns outright. */
export const GENERATED_FILE_PATTERN = /^(?:r_cg_.*|r_main|r_systeminit)\.[ch]$/i;

export interface CodegenStage {
    n: number;
    stage: string;
    ok: boolean;
    value?: unknown;
    error?: string;
    trace?: string;
}

/** What the engine says about itself once the bootstrap has run. */
export interface EngineFacts {
    /** Whether CPProjectManager.ProjectMap holds an AppliletProject for this project. */
    projectBound: boolean;
    /** AppliletProject.MCUName, e.g. "r5f100le". Null when unbound. */
    mcuName: string | null;
    /** AppliletProject.ChipName. */
    chipName: string | null;
    /** Device family the engine loaded, e.g. "RL78G13". */
    deviceFamily: string | null;
    /** Code-generator back end, e.g. "CCRL". "CC78K0R" is the unloaded default. */
    compiler: string | null;
    /** Peripheral modules the device library supplied. Zero means nothing loaded. */
    moduleCount: number;
    modules: string[];
    /** Names of the project kinds CPProjectManager ended up with. */
    adapters: string[];
}

export interface GateCheck {
    name: string;
    ok: boolean;
    expected: string;
    actual: string;
    /** Why this check exists, so a failure report explains itself. */
    why: string;
}

export interface GateVerdict {
    passed: boolean;
    checks: GateCheck[];
}

/** What the project file claims, read without CS+. */
export interface ExpectedDevice {
    /** `<DeviceName>` from the .mtpj, e.g. "R5F100LE". */
    mcu: string;
    /** Root tag of the Code Generator payload, e.g. "RL78G13". */
    family: string;
}

/** `<DeviceName>R5F100LE</DeviceName>` -- the chip the project is built for. */
const DEVICE_NAME = /<DeviceName>([^<]+)<\/DeviceName>/g;

/**
 * Read the device the project declares.
 *
 * The tag repeats -- once per build tool and once per debug tool -- and every
 * occurrence in a coherent project names the same chip. A disagreement is
 * reported rather than silently resolved: generating against the wrong half of a
 * half-migrated project is exactly the failure the gate exists to prevent.
 */
export function readExpectedDevice(projectFileText: string, cgFamily: string): ExpectedDevice {
    const names = [...projectFileText.matchAll(DEVICE_NAME)].map((m) => m[1]);
    if (names.length === 0) {
        throw new Error("Project file declares no <DeviceName>; cannot verify the device.");
    }
    const distinct = [...new Set(names.map((n) => n.trim().toUpperCase()))];
    if (distinct.length > 1) {
        throw new Error(
            `Project file declares more than one device (${distinct.join(", ")}). ` +
                "Refusing to generate against an ambiguous target.",
        );
    }
    return { mcu: names[0].trim(), family: cgFamily };
}

function eq(a: string | null, b: string | null): boolean {
    return a !== null && b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Decide whether the engine is populated well enough to trust its output.
 *
 * The decisive check is the MCU cross-check: the project file and the engine
 * arrive at the chip name by completely independent routes, so agreement means
 * the device library really did load for this project rather than defaulting.
 */
export function evaluateGate(expected: ExpectedDevice, facts: EngineFacts): GateVerdict {
    const checks: GateCheck[] = [
        {
            name: "projectBound",
            ok: facts.projectBound,
            expected: "true",
            actual: String(facts.projectBound),
            why: "The engine must hold an AppliletProject for this exact project object.",
        },
        {
            name: "mcuMatches",
            ok: eq(facts.mcuName, expected.mcu),
            expected: expected.mcu,
            actual: facts.mcuName ?? "(none)",
            why: "Project file and engine must independently name the same chip.",
        },
        {
            name: "familyMatches",
            ok: eq(facts.deviceFamily, expected.family),
            expected: expected.family,
            actual: facts.deviceFamily ?? "(none)",
            why: "The device library loaded must be the one the settings were written for.",
        },
        {
            name: "modulesLoaded",
            ok: facts.moduleCount > 0,
            expected: "> 0",
            actual: String(facts.moduleCount),
            why: "An empty module list means no peripheral definitions were loaded at all.",
        },
        {
            name: "compilerSelected",
            ok: facts.compiler !== null && facts.compiler.trim() !== "",
            expected: "non-empty",
            actual: facts.compiler ?? "(none)",
            why: "The code-generator back end picks the output dialect.",
        },
    ];

    return { passed: checks.every((c) => c.ok), checks };
}

/**
 * Confirm the in-script gate reached the same verdict as {@link evaluateGate}.
 * A disagreement means the two implementations have drifted apart, which is a
 * defect in this file rather than a problem with the project.
 */
export function crossCheckGate(verdict: GateVerdict, scriptSaidSafe: boolean): string | null {
    if (verdict.passed === scriptSaidSafe) return null;
    return (
        `Safety gate disagreement: this server computed ${verdict.passed} but the in-process ` +
        `gate computed ${scriptSaidSafe}. Generation was not trusted. This is a bug in ` +
        "src/scripts/codegen-script.ts, not in the project."
    );
}

/** One file as the script saw it. */
export interface FileStat {
    size: number;
    /** MD5 of the file contents; the only reliable change signal within one second. */
    hash: string;
}

export interface GenerationReport {
    /** Directory the script actually scanned. */
    dir: string;
    /** IronPython traceback from Generate(), or null on success. */
    error: string | null;
    created: string[];
    /**
     * Files whose bytes differ. Code Generator rewrites every file it owns on
     * every run and stamps the date into each header banner, so this is close to
     * "all of them" whenever a run crosses midnight.
     */
    changed: string[];
    /**
     * The list that actually means something: files that differ once the
     * "Creation Date:" line is discounted. Empty here with a full `changed` list
     * means the settings produced identical code.
     */
    changedBeyondHeader: string[];
    unchanged: string[];
    /** Present in the "before" snapshot but gone afterwards. */
    removed: string[];
}

export interface CodegenScriptResult {
    stages: CodegenStage[];
    facts: EngineFacts;
    /** The gate as computed inside the CS+ process. */
    scriptSafeToGenerate: boolean;
    /** Null when generation was not attempted. */
    generation: GenerationReport | null;
    /** Non-fatal notes, e.g. the expected throw at the tail of Active(). */
    notes: string[];
}

export interface CodegenScriptArgs extends Record<string, unknown> {
    /** Root of the CS+ CC folder; the plug-in assemblies hang off it. */
    csRoot: string;
    /** False runs the bootstrap and reports, but never calls Generate(). */
    generate: boolean;
    expectMcu: string;
    expectFamily: string;
}

/**
 * The `/ps` script body. Runs as the interior of `def __main(ARGS):`.
 *
 * STAY ON THIS THREAD. CodePartTool's static constructor installs
 * STAThreadInvokeUtility.threadCaller wrapping a Control created on whichever
 * thread touches the type first. That Control has no handle, so InvokeRequired is
 * false and Generate() runs in place. Marshalling from another thread would need
 * a message pump the console build does not have, and would deadlock.
 */
export const CODEGEN_BOOTSTRAP = `
import os
import re as _re
import clr
import hashlib

clr.AddReference("System")
import System
from System.Reflection import BindingFlags

NPI = BindingFlags.NonPublic | BindingFlags.Instance

CS_ROOT = ARGS["csRoot"]
CP_DIR = os.path.join(CS_ROOT, "Plugins", "CodePart")

clr.AddReferenceToFileAndPath(os.path.join(CS_ROOT, "Ide.dll"))
clr.AddReferenceToFileAndPath(os.path.join(CP_DIR, "CodeCommonLibrary.dll"))
clr.AddReferenceToFileAndPath(os.path.join(CP_DIR, "CodePart.dll"))

from RenesasElectronics.MicomTool.Projects import ProjectManager
from RenesasElectronics.MicomTool.CodeGenerator.Common import DeviceTC
from RenesasElectronics.MicomTool.CodePart import (
    CodePartManager, CodePartTool, CodePartFactoryHelper)
from RenesasElectronics.MicomTool.CodePart.Projects import CPProjectManager

STATE = {}
STAGES = []
NOTES = []


def stage(n, name, fn):
    rec = {"n": n, "stage": name}
    try:
        rec["value"] = fn()
        rec["ok"] = True
    except Exception:
        rec["ok"] = False
        rec["error"] = traceback.format_exc().splitlines()[-1]
        rec["trace"] = traceback.format_exc()[-1200:]
    STAGES.append(rec)
    return rec


def s1_project():
    prj = ProjectManager.Instance.CurrentProject
    if prj is None:
        raise Exception("CS+ reported no CurrentProject")
    STATE["prj"] = prj
    return {"path": str(prj.ProjectFilePath),
            "deviceListCount": DeviceTC.DeviceList.Count}


def s2_load_devices():
    before = DeviceTC.DeviceList.Count
    DeviceTC.LoadDevices()
    return {"before": before, "after": DeviceTC.DeviceList.Count}


def s3_adapters():
    # GetPrjectAdapters -- the typo is in the shipped binary, not here.
    cpm = CPProjectManager.Instance
    mi = clr.GetClrType(CPProjectManager).GetMethod("GetPrjectAdapters", NPI)
    if mi is None:
        raise Exception("CPProjectManager.GetPrjectAdapters not found")
    before = cpm.ProjectAdapters.Count
    mi.Invoke(cpm, None)
    STATE["adapters"] = [str(a.GetType().Name) for a in cpm.ProjectAdapters]
    return {"before": before, "after": cpm.ProjectAdapters.Count,
            "adapters": STATE["adapters"]}


def s4_factory():
    # CodePartPlugin.startCore() never ran, so no factory is registered. Calling
    # startCore itself is harmful here: it installs CPMessageBoxShower, which pops
    # modal dialogs and would hang an unattended run.
    mgr = CodePartManager.Instance
    fi = clr.GetClrType(CodePartManager).BaseType.GetField("factoryHelperList", NPI)
    if fi is None:
        raise Exception("factoryHelperList not found on the factory manager base")
    before = fi.GetValue(mgr).Count
    if before == 0:
        mgr.AddFactory(CodePartFactoryHelper())
    return {"before": before, "after": fi.GetValue(mgr).Count}


def s5_attach():
    mgr = CodePartManager.Instance
    prj = STATE["prj"]
    tool = mgr.GetTool(prj)
    created = False
    if tool is None:
        tool = mgr.SetToolToProject(prj, CodePartFactoryHelper.guid)
        created = True
    if tool is None:
        raise Exception("SetToolToProject returned null")
    STATE["tool"] = tool
    lm = clr.GetClrType(CodePartTool).GetMethod(
        "Load", NPI, None, System.Array[System.Type]([prj.GetType()]), None)
    if lm is None:
        raise Exception("CodePartTool.Load(Project) not found")
    lm.Invoke(tool, System.Array[System.Object]([prj]))
    return {"created": created, "actived": tool.Actived}


def s6_active():
    tool = STATE.get("tool")
    if tool is None:
        raise Exception("no tool from the attach stage")
    try:
        tool.Active()
    except Exception:
        # Active()'s last statement is PanelCreatorCodePart.Instance.ShowTool(this),
        # which is pure GUI. Everything that builds the engine model runs before it,
        # so a throw here is expected and survivable -- Actived still flips to true.
        NOTES.append("Active() threw at its GUI tail (expected): "
                     + traceback.format_exc().splitlines()[-1])
    return {"actived": tool.Actived}


def s7_facts():
    prj = STATE["prj"]
    cpm = CPProjectManager.Instance
    facts = {"projectBound": False, "mcuName": None, "chipName": None,
             "deviceFamily": None, "compiler": None, "moduleCount": 0,
             "modules": [], "adapters": STATE.get("adapters", [])}
    app = cpm.ProjectMap[prj] if cpm.ProjectMap.ContainsKey(prj) else None
    if app is not None:
        facts["projectBound"] = True
        facts["mcuName"] = str(app.MCUName)
        facts["chipName"] = str(app.ChipName)
        dev = app.Device
        if dev is not None:
            facts["deviceFamily"] = str(dev.DeviceName)
            facts["compiler"] = str(dev.PrjCompiler)
            facts["moduleCount"] = dev.ModuleList.Count
            facts["modules"] = sorted([str(k) for k in dev.ModuleList.Keys])
    if facts["deviceFamily"] is None:
        # Fall back to the singleton when the project map came up empty, so the
        # gate can report what actually loaded instead of a row of nulls.
        d = DeviceTC.Instance
        if d is not None:
            facts["deviceFamily"] = str(d.DeviceName)
            facts["compiler"] = str(d.PrjCompiler)
            facts["moduleCount"] = d.ModuleList.Count
    STATE["facts"] = facts
    return facts


stage(1, "current project", s1_project)
stage(2, "DeviceTC.LoadDevices", s2_load_devices)
stage(3, "rebuild ProjectAdapters", s3_adapters)
stage(4, "register tool factory", s4_factory)
stage(5, "attach CodePartTool", s5_attach)
stage(6, "CodePartTool.Active", s6_active)
stage(7, "read engine facts", s7_facts)

# ---- the last line of defence -------------------------------------------
# Deliberately duplicates evaluateGate() at the top of this same file. This is
# the only gate that can actually stop the call; the TypeScript one exists to be
# testable and to explain itself. The server cross-checks that both agreed.
f = STATE.get("facts") or {}


def _same(a, b):
    return a is not None and b is not None and str(a).strip().lower() == str(b).strip().lower()


SAFE = bool(f.get("projectBound")
            and _same(f.get("mcuName"), ARGS["expectMcu"])
            and _same(f.get("deviceFamily"), ARGS["expectFamily"])
            and f.get("moduleCount", 0) > 0
            and (f.get("compiler") or "").strip() != "")
`;

/**
 * The generation body: everything above, then the snapshot-generate-snapshot that
 * makes the result reviewable. Split from the bootstrap so other scripts -- the
 * peripheral enabler in particular -- get the same seven stages and the same gate
 * without copying them.
 */
export const CODEGEN_BODY =
    CODEGEN_BOOTSTRAP +
    String.raw`
def _is_generated(name):
    low = name.lower()
    if not (low.endswith(".c") or low.endswith(".h")):
        return False
    return low.startswith("r_cg_") or low in ("r_main.c", "r_main.h",
                                              "r_systeminit.c", "r_systeminit.h")


# Every generated file carries "* Creation Date: YYYY/M/D" in its header banner,
# so a regeneration that crosses midnight rewrites all of them even when not one
# setting changed. Hash the file a second time with that line removed, and the
# report can say which files changed for a reason that matters.
_STAMP = _re.compile(r"^.*Creation Date:.*$", _re.M)


def _snapshot(d):
    snap = {}
    for root, dirs, files in os.walk(d):
        for n in files:
            if not _is_generated(n):
                continue
            p = os.path.join(root, n)
            key = os.path.relpath(p, d).replace("\\", "/")
            try:
                fh = open(p, "rb")
                data = fh.read()
                fh.close()
                body = _STAMP.sub("", data)
                snap[key] = {
                    "size": len(data),
                    "hash": hashlib.md5(data).hexdigest(),
                    "bodyHash": hashlib.md5(body).hexdigest(),
                }
            except Exception:
                snap[key] = {"size": -1, "hash": "", "bodyHash": ""}
    return snap


generation = None
if ARGS["generate"] and SAFE:
    tool = STATE.get("tool")
    d = os.path.dirname(str(STATE["prj"].ProjectFilePath))
    before = _snapshot(d)
    gen_error = None
    try:
        tool.Generate()
    except Exception:
        gen_error = traceback.format_exc()[-1200:]
    after = _snapshot(d)
    kept = [n for n in after if n in before]
    generation = {
        "dir": d,
        "error": gen_error,
        "created": sorted([n for n in after if n not in before]),
        "changed": sorted([n for n in kept if after[n]["hash"] != before[n]["hash"]]),
        "changedBeyondHeader": sorted(
            [n for n in kept if after[n]["bodyHash"] != before[n]["bodyHash"]]),
        "unchanged": sorted([n for n in kept if after[n]["hash"] == before[n]["hash"]]),
        "removed": sorted([n for n in before if n not in after]),
    }

return {
    "stages": STAGES,
    "facts": STATE.get("facts") or {
        "projectBound": False, "mcuName": None, "chipName": None,
        "deviceFamily": None, "compiler": None, "moduleCount": 0,
        "modules": [], "adapters": [],
    },
    "scriptSafeToGenerate": SAFE,
    "generation": generation,
    "notes": NOTES,
}
`;
