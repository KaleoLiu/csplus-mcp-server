import { CODEGEN_BOOTSTRAP } from "./codegen-script.js";

/**
 * Turning a peripheral on, headlessly.
 *
 * WHAT THE SWITCH ACTUALLY IS
 *
 *   Not the `.mtpj`. Setting `SetFlag="True"` on either the outer or the inner
 *   MACRO element changes nothing, and neither does the peripheral's own
 *   `Operation` setting -- all three were measured. The engine decides per
 *   *function*, from `InUse` on each entry under `GetFuncNode(module)`:
 *
 *       PORT: <r_cg_port.c InUse="1"><R_PORT_Create InUse="1"/>   emits code
 *       WDT:  <r_cg_wdt.c  InUse="0"><R_WDT_Create  InUse="0"/>   emits nothing
 *
 *   So enabling means walking that node and calling SetFuncUsage on every
 *   function, plus SetFileUsage on every file.
 *
 * TWO TRAPS, BOTH MEASURED
 *
 *   1. `SetFuncUsage` has two two-parameter overloads. The wrong one takes a
 *      StringCollection and silently does nothing -- GetFuncUsage stays 0 and
 *      the generated file comes out as an empty skeleton. Overloads are resolved
 *      by parameter type here, never by arity.
 *
 *   2. `GetModuleMacros` builds the peripheral's controls in their *default*
 *      state. Saving without loading the stored values first writes those
 *      defaults over a peripheral that was already configured. Measured: doing
 *      this to a project with PORT set up dropped R_PORT_Create entirely while
 *      leaving all 290 PORT settings in the file, so the damage was invisible in
 *      a diff of the project. `GetSetting` before any save is not optional.
 */

export interface EnabledPeripheral {
    name: string;
    ok: boolean;
    /** Macro control class the engine built, e.g. "Adc". Null when it has none. */
    macro: string | null;
    /** Every macro the module holds -- Serial has SAU0, SAU1 and IICA0. */
    macros?: string[];
    files: string[];
    functions: string[];
    /** How many of them the engine actually accepted. */
    functionsEnabled?: number;
    error?: string;
}

export interface EnableResult {
    peripherals: EnabledPeripheral[];
    /** Peripherals the device has, for when the caller named one it does not. */
    available: string[];
    saved: boolean;
    generated: boolean;
    generateError: string | null;
    /** Generated files that appeared, relative to the project folder. */
    newFiles: string[];
    /** Files added to the project's source list, and any that could not be. */
    registered: string[];
    /** Generated files Code Generator had already put in the project itself. */
    alreadyInProject: string[];
    registerErrors: Record<string, string>;
    scriptSafeToGenerate: boolean;
    facts: unknown;
    notes: string[];
}

export const ENABLE_BODY =
    CODEGEN_BOOTSTRAP +
    String.raw`
import System.Collections.Specialized as SC


def _is_gen_name(name):
    low = name.lower()
    if not (low.endswith(".c") or low.endswith(".h")):
        return False
    return low.startswith("r_cg_") or low in ("r_main.c", "r_systeminit.c")


result = {
    "peripherals": [], "available": [], "saved": False, "generated": False,
    "generateError": None, "newFiles": [], "registered": [], "registerErrors": {},
    "alreadyInProject": [],
    "scriptSafeToGenerate": SAFE, "facts": STATE.get("facts"), "notes": NOTES,
}

if not SAFE:
    return result

prj = STATE["prj"]
tool = STATE["tool"]
cpm = CPProjectManager.Instance
app = cpm.ProjectMap[prj]
dev = app.Device
DT = clr.GetClrType(DeviceTC)
ANY2 = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static

result["available"] = sorted([str(k) for k in dev.ModuleList.Keys])


def api(name, args, types=None):
    """Invoke a DeviceTC method, resolving overloads by parameter type.

    Arity alone is not enough: SetFuncUsage(String, Boolean) and
    SetFuncUsage(String, StringCollection) both take two arguments, and picking
    the second one fails silently.
    """
    chosen = None
    for m in DT.GetMethods(ANY2):
        if m.Name != name or m.GetParameters().Length != len(args):
            continue
        if types is not None and [p.ParameterType.Name for p in m.GetParameters()] != types:
            continue
        chosen = m
        break
    if chosen is None:
        raise Exception("no matching overload for %s" % name)
    return chosen.Invoke(dev, System.Array[System.Object](list(args)))


def _collect_groups(el, out):
    """Grouping levels inside a file: the sub-macros and channels.

    These are the names SetFuncUsage's StringCollection overload takes -- see
    _clear_usage below for why that matters.
    """
    for child in el.ChildNodes:
        if str(child.Name) == "Type":
            continue
        if child.Attributes is None or child.Attributes["LibName"] is None:
            out.append(str(child.Name))
            _collect_groups(child, out)


def _collect_funcs(el, out):
    """Walk a file's subtree collecting the actual function entries.

    The tree is not two levels deep. A peripheral with sub-macros nests further,
    and one with channels nests further again:

        <r_cg_timer.c>
          <Type .../>                              prototypes, not functions
          <TAU0 InUse="2">                         sub-macro (the unit)
            <R_TAU0_Create LibName=... InUse="0"/> a function
            <Channel0 InUse="">                    per-channel group
              <R_TAU0_Channel0_Start LibName=.../> a function

    Treating every child of the file as a function -- which is what this used to
    do -- calls SetFuncUsage("TAU0") and SetFuncUsage("SAU0"), names that are not
    functions. Nothing errors, GetFuncUsage stays 0, and the generated file comes
    out as a skeleton with no code in it while the tool reports success.

    A node is a function exactly when it carries LibName; everything else with
    children is a grouping level to descend into.
    """
    for child in el.ChildNodes:
        if str(child.Name) == "Type":
            continue
        if child.Attributes is not None and child.Attributes["LibName"] is not None:
            out.append(str(child.Name))
        else:
            _collect_funcs(child, out)


def func_node_contents(name):
    """Every file the module owns, every function in them, and the groups between."""
    node = api("GetFuncNode", [name])
    files, funcs, groups = [], [], []
    if node is not None:
        for file_el in node.ChildNodes:
            files.append(str(file_el.Name))
            _collect_funcs(file_el, funcs)
            _collect_groups(file_el, groups)
    return files, funcs, groups


def _clear_usage(module, groups):
    """Turn every function of a module off.

    SetFuncUsage(functionName, False) does NOT do this: measured on PORT, the
    call returns without error and GetFuncUsage("R_PORT_Create") stays 1. The
    boolean overload only ever turns things on.

    The other two-argument overload -- SetFuncUsage(macro, StringCollection) --
    replaces a macro's whole used-function set, so passing an empty collection
    clears it. Measured on the same function: usage went 1 -> 0.

    The macro argument is a sub-macro or channel name from the func node, or the
    module's own name when it has no sub-macros, so every candidate is tried.
    """
    empty = SC.StringCollection()
    for macro in [module] + list(groups):
        try:
            api("SetFuncUsage", [macro, empty], ["String", "StringCollection"])
        except Exception:
            pass


enable = bool(ARGS["enable"])

for name in ARGS["peripherals"]:
    rec = {"name": name, "ok": False, "macro": None, "files": [], "functions": []}
    try:
        if not dev.ModuleList.ContainsKey(name):
            raise Exception("this device has no peripheral called %s" % name)
        mod = dev.ModuleList[name]

        api("SetModuleUse", [name, enable])
        api("GetModuleMacros", [mod])
        mc = mod.ActiveMacro
        rec["macro"] = str(mc).split(".")[-1] if mc is not None else None

        # A module can hold several macros -- Serial has SAU0, SAU1 and IICA0 --
        # and ActiveMacro is only ever one of them. Loading and saving just that
        # one leaves the others' stored settings unread, and the following
        # SaveModule then writes their control defaults back over the file.
        # Measured: IICA0.Mode set to "Master" reverted to "Unused" on the next
        # run, and R_IICA0_Create() generated as an empty function.
        macros = []
        try:
            for key in mod.MacroList.Keys:
                macros.append(mod.MacroList[key])
        except Exception:
            if mc is not None:
                macros = [mc]
        rec["macros"] = sorted([str(m).split(".")[-1] for m in macros])

        # Load the stored configuration into the freshly built controls BEFORE
        # anything is saved. See trap 2 in this file's header.
        for m in macros:
            api("GetSetting", [m])

        files, funcs, groups = func_node_contents(name)
        rec["files"] = files
        rec["functions"] = funcs

        # Persist the control state FIRST. SaveModule re-derives the usage flags
        # from the controls and writes them back, so any usage change made before
        # it is silently undone -- measured: a cleared WDT came back as InUse="2".
        for m in macros:
            api("SaveSetting", [m])
        api("SaveModule", [mod, True])

        # Usage flags last, so nothing overwrites them. Clearing first matters
        # even when enabling: turning functions on is additive, so without it a
        # second call can never narrow the previous selection.
        _clear_usage(name, groups)
        for f in files:
            api("SetFileUsage", [f, enable], ["String", "Boolean"])
        if enable:
            for fn in funcs:
                api("SetFuncUsage", [fn, True], ["String", "Boolean"])

        # Confirm the engine actually took the usage flags. Enabling a name that
        # is not a function is silently ignored, and the only visible result is a
        # generated file with no code in it -- reported as success.
        if enable and funcs:
            taken = 0
            for fn in funcs:
                try:
                    if int(api("GetFuncUsage", [fn])) > 0:
                        taken += 1
                except Exception:
                    pass
            rec["functionsEnabled"] = taken
            if taken == 0:
                raise Exception(
                    "the engine accepted none of the %d function names for %s; "
                    "it would generate an empty file" % (len(funcs), name))
        rec["ok"] = True
    except Exception:
        rec["error"] = traceback.format_exc().splitlines()[-1][:220]
    result["peripherals"].append(rec)

try:
    result["saved"] = bool(project.Save())
except Exception:
    result["notes"].append("project.Save() failed: "
                           + traceback.format_exc().splitlines()[-1][:180])

if ARGS["generate"] and any([r["ok"] for r in result["peripherals"]]):
    d = os.path.dirname(str(prj.ProjectFilePath))
    before = set([n for n in os.listdir(d) if _is_gen_name(n)])
    try:
        tool.Generate()
        result["generated"] = True
    except Exception:
        result["generateError"] = traceback.format_exc()[-800:]
    after = set([n for n in os.listdir(d) if _is_gen_name(n)])
    result["newFiles"] = sorted(after - before)

    # Code Generator does add the files it creates to the project -- but only in
    # memory. The save above ran BEFORE generation, so without a second save the
    # files sit on disk, appear in File.Information(), and are absent from the
    # .mtpj: the next session does not compile them. The loop below is the
    # belt-and-braces half; the unconditional save at the end is the one that
    # actually matters.
    if ARGS["registerFiles"]:
        # project.File.Exists() answers "is there such a file on disk", NOT "is it
        # in the project" -- it returns True for every freshly generated file and
        # would skip all of them. Membership comes from File.Information().
        already = set([os.path.normcase(os.path.abspath(str(f)))
                       for f in project.File.Information()])
        result["alreadyInProject"] = sorted(
            [n for n in result["newFiles"]
             if os.path.normcase(os.path.abspath(os.path.join(d, n))) in already])
        for n in result["newFiles"]:
            full = os.path.join(d, n)
            try:
                if os.path.normcase(os.path.abspath(full)) in already:
                    continue
                if project.File.Add(full):
                    result["registered"].append(n)
                else:
                    result["registerErrors"][n] = "CS+ refused the addition"
            except Exception:
                result["registerErrors"][n] = traceback.format_exc().splitlines()[-1][:180]
        # Save unconditionally. Code Generator adds the files it creates to the
        # in-memory project itself, so "we added nothing" does not mean "there is
        # nothing to persist" -- and skipping the save leaves the files on disk,
        # present in File.Information(), and absent from the .mtpj.
        try:
            result["saved"] = bool(project.Save())
        except Exception:
            result["registerErrors"]["(save)"] = \
                traceback.format_exc().splitlines()[-1][:180]

return result
`;

/**
 * Round-trip the stored settings through the engine so the project file records
 * what the engine actually accepted.
 *
 * The engine takes a value it cannot represent and silently substitutes one it
 * can: writing `Resolution = "12bit"` to an RL78/G13 ADC leaves the project file
 * saying 12bit while the generated code initialises the converter to 10-bit. No
 * error is raised anywhere, and the build succeeds.
 *
 * `GetSetting` loads the stored values into the peripheral's controls -- which is
 * where an impossible value is dropped -- and `SaveSetting` writes the controls
 * back out. Comparing the file before and after is therefore a complete,
 * device-agnostic answer to "which of my values did the engine take?", with no
 * schema to maintain.
 */
/**
 * Generate, then register what generation wrote, in a session of its own.
 *
 * Enabling a peripheral and generating in the *same* CS+ session hangs on the F
 * families: `csplus_enable_peripheral("PORT")` on an RL78/F13 was still running
 * at fifteen minutes, while the same enable with `generate:false` takes seven
 * seconds and a standalone generate takes nine. Neither half is slow; the
 * combination is what stops. Measured on F13, F13's second stem, F14 and F15 --
 * PORT every time, other peripherals intermittently -- and never on a G or L
 * part.
 *
 * Splitting them cannot be done by simply calling csplus_generate_code
 * afterwards, because that does not register the files it writes: measured, the
 * driver lands on disk, stays out of the .mtpj, and is never compiled while the
 * build still reports success. So the registration half has to come along, and
 * that is what this body is.
 */
export const GENERATE_AND_REGISTER_BODY =
    CODEGEN_BOOTSTRAP +
    String.raw`
def _is_gen_name(name):
    low = name.lower()
    if not (low.endswith(".c") or low.endswith(".h")):
        return False
    return low.startswith("r_cg_") or low in ("r_main.c", "r_systeminit.c")


result = {"generated": False, "generateError": None, "newFiles": [],
          "registered": [], "registerErrors": {}, "alreadyInProject": [],
          "saved": False, "scriptSafeToGenerate": SAFE,
          "facts": STATE.get("facts"), "notes": NOTES}

if not SAFE:
    return result

prj = STATE["prj"]
tool = STATE["tool"]
d = os.path.dirname(str(prj.ProjectFilePath))

before = set([n for n in os.listdir(d) if _is_gen_name(n)])
try:
    tool.Generate()
    result["generated"] = True
except Exception:
    result["generateError"] = traceback.format_exc()[-800:]
after = set([n for n in os.listdir(d) if _is_gen_name(n)])
result["newFiles"] = sorted(after - before)

if ARGS["registerFiles"]:
    # File.Exists() answers "is there such a file on disk", NOT "is it in the
    # project": it returns True for every freshly generated file and would skip
    # all of them. Membership comes from File.Information().
    already = set([os.path.normcase(os.path.abspath(str(f)))
                   for f in project.File.Information()])
    result["alreadyInProject"] = sorted(
        [n for n in result["newFiles"]
         if os.path.normcase(os.path.abspath(os.path.join(d, n))) in already])
    for n in result["newFiles"]:
        full = os.path.join(d, n)
        try:
            if os.path.normcase(os.path.abspath(full)) in already:
                continue
            if project.File.Add(full):
                result["registered"].append(n)
            else:
                result["registerErrors"][n] = "CS+ refused the addition"
        except Exception:
            result["registerErrors"][n] = traceback.format_exc().splitlines()[-1][:180]

# Unconditionally: Code Generator adds the files it writes to the in-memory
# project itself, so "we added nothing" does not mean "there is nothing to
# persist" -- and skipping the save leaves them on disk and out of the .mtpj.
try:
    result["saved"] = bool(project.Save())
except Exception:
    result["registerErrors"]["(save)"] = traceback.format_exc().splitlines()[-1][:180]

return result
`;

export const NORMALISE_BODY =
    CODEGEN_BOOTSTRAP +
    `
result = {"normalised": [], "failed": {}, "scriptSafeToGenerate": SAFE, "notes": NOTES}
if not SAFE:
    return result

prj = STATE["prj"]
cpm = CPProjectManager.Instance
app = cpm.ProjectMap[prj]
dev = app.Device
DT = clr.GetClrType(DeviceTC)
ANY2 = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static


def api(name, args, types=None):
    for m in DT.GetMethods(ANY2):
        if m.Name != name or m.GetParameters().Length != len(args):
            continue
        if types is not None and [p.ParameterType.Name for p in m.GetParameters()] != types:
            continue
        return m.Invoke(dev, System.Array[System.Object](list(args)))
    raise Exception("no matching overload for %s" % name)


result["unknown"] = []
wanted = ARGS["peripherals"] or sorted([str(k) for k in dev.ModuleList.Keys])
for name in wanted:
    try:
        if not dev.ModuleList.ContainsKey(name):
            # Say so. Silently skipping is how a round-trip that checked nothing
            # came back reporting every value as accepted.
            result["unknown"].append(name)
            continue
        mod = dev.ModuleList[name]
        api("GetModuleMacros", [mod])
        mc = mod.ActiveMacro
        if mc is None:
            continue
        api("GetSetting", [mc])
        api("SaveSetting", [mc])
        api("SaveModule", [mod, True])
        result["normalised"].append(name)
    except Exception:
        result["failed"][name] = traceback.format_exc().splitlines()[-1][:200]

try:
    project.Save()
except Exception:
    result["failed"]["(save)"] = traceback.format_exc().splitlines()[-1][:200]

return result
`;
