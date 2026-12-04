import { CODEGEN_BOOTSTRAP } from "./codegen-script.js";

/**
 * Reading and pressing the controls a peripheral's settings actually are.
 *
 * A peripheral's settings live on a WinForms UserControl: `GetSetting` pushes the
 * stored values into real combo boxes, radio buttons and check boxes, and
 * `SaveSetting` reads them back. That is the mechanism behind rule 1.2d -- a
 * value matching no item is dropped in silence.
 *
 * Two things follow, and both are why this file exists.
 *
 * **Controls must be found by capability, never by type name.** Renesas ships its
 * own control classes -- `ImageCombo` for channel modes and trigger sources,
 * `_78K0RIntPRCombo` for interrupt priority, `CheckedListBox`, `DateTimePicker`.
 * Matching `ComboBox` / `RadioButton` / `CheckBox` by name reports every one of
 * them as absent, which is how Serial and TAU were recorded as having no
 * interface at all when their channel-mode selectors were there the whole time.
 * So: anything with an `Items` collection is a list, anything with a `Checked`
 * property is checkable.
 *
 * **An index is not a value.** The stored setting for a trigger source is a
 * position in a list whose contents differ by part: on an R5F104AA `Source = 26`
 * is "Timer RG compare match B", and on an R5F104PL the same 26 is "Timer RD
 * compare match A0", because that part offers eleven more sources. Copying the
 * number between projects is accepted, round-trips cleanly, builds -- and selects
 * the wrong trigger, with nothing anywhere reporting it. Selecting by the item's
 * text is what survives a change of part.
 */

/** Walk the control tree by what a control can do, not by what it is called. */
const CONTROL_WALK = `
def _asc(v):
    """The payload must be ASCII: item text contains characters like the micro
    sign, and json.dumps throws inside CS+ on anything else."""
    s = str(v)
    buf = []
    for ch in s:
        o = ord(ch)
        buf.append(ch if 32 <= o < 127 else "?")
    return "".join(buf)


def _kind(ctrl):
    """list / checkable / text, decided by capability. A whitelist of stock
    WinForms type names misses every Renesas control."""
    try:
        ctrl.Items.Count
        return "list"
    except Exception:
        pass
    try:
        ctrl.Checked
        return "checkable"
    except Exception:
        pass
    if str(ctrl.GetType().Name) in ("TextBox", "NumericUpDown"):
        return "text"
    return None


def _walk(ctrl, depth, acc):
    if depth > 12:
        return
    for child in ctrl.Controls:
        kind = _kind(child)
        if kind is not None:
            acc.append((child, kind))
        _walk(child, depth + 1, acc)


def _describe(ctrl, kind, macro, index):
    rec = {"macro": macro, "name": _asc(ctrl.Name), "type": _asc(ctrl.GetType().Name),
           "kind": kind, "index": index}
    try:
        rec["enabled"] = bool(ctrl.Enabled)
    except Exception:
        pass
    if kind == "list":
        try:
            rec["items"] = [_asc(ctrl.Items[i]) for i in range(ctrl.Items.Count)]
            rec["selected"] = _asc(ctrl.Text)
        except Exception:
            rec["items"] = []
    elif kind == "checkable":
        try:
            rec["checked"] = bool(ctrl.Checked)
            rec["label"] = _asc(ctrl.Text)[:120]
        except Exception:
            pass
    else:
        try:
            rec["value"] = _asc(ctrl.Text)
        except Exception:
            pass
    return rec


def _macros_of(mod, name):
    api("SetModuleUse", [name, True])
    api("GetModuleMacros", [mod])
    found = []
    try:
        for key in mod.MacroList.Keys:
            found.append((str(key), mod.MacroList[key]))
    except Exception:
        if mod.ActiveMacro is not None:
            found.append((str(mod.ActiveMacro.MacroName), mod.ActiveMacro))
    return found


def _controls_for(name):
    """Every control the peripheral offers, with a stable index per control name.

    The index matters: a peripheral has one cmbChannel per channel and one
    imgCmbSource per DTC control-data block, all sharing a name, so the name
    alone cannot address them.
    """
    mod = dev.ModuleList[name]
    out_controls = []
    for macro_name, mc in _macros_of(mod, name):
        if mc is None:
            continue
        try:
            api("GetSetting", [mc])
        except Exception:
            pass
        acc = []
        _walk(mc, 0, acc)
        seen = {}
        for ctrl, kind in acc:
            key = macro_name + "." + _asc(ctrl.Name)
            n = seen.get(key, 0)
            seen[key] = n + 1
            out_controls.append(_describe(ctrl, kind, macro_name, n))
    return mod, out_controls
`;

const API_HELPER = `
prj = STATE["prj"]
dev = CPProjectManager.Instance.ProjectMap[prj].Device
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
`;

export interface ControlRecord {
    macro: string;
    name: string;
    type: string;
    kind: "list" | "checkable" | "text";
    index: number;
    enabled?: boolean;
    items?: string[];
    selected?: string;
    checked?: boolean;
    label?: string;
    value?: string;
}

export interface ReadControlsResult {
    safe: boolean;
    peripherals: { name: string; controls: ControlRecord[]; error?: string }[];
    available: string[];
    facts: unknown;
    notes: string[];
}

export const READ_CONTROLS_BODY = `${CODEGEN_BOOTSTRAP}${API_HELPER}${CONTROL_WALK}
out = {"safe": SAFE, "peripherals": [], "available": [],
       "facts": STATE.get("facts"), "notes": NOTES}
if not SAFE:
    return out

out["available"] = sorted([str(k) for k in dev.ModuleList.Keys])

wanted = ARGS["peripherals"] or out["available"]
for name in wanted:
    rec = {"name": name, "controls": []}
    if not dev.ModuleList.ContainsKey(name):
        rec["error"] = "this device has no peripheral called %s" % name
        out["peripherals"].append(rec)
        continue
    try:
        mod, controls = _controls_for(name)
        rec["controls"] = controls
    except Exception:
        rec["error"] = traceback.format_exc().splitlines()[-1][:200]
    out["peripherals"].append(rec)

return out
`;

export interface SetControlsResult {
    safe: boolean;
    applied: { control: string; from: string; to: string }[];
    cleared: string[];
    rejected: { control: string; reason: string; offered?: string[] }[];
    saved: boolean;
    error: string | null;
    facts: unknown;
    notes: string[];
}

export const SET_CONTROLS_BODY = `${CODEGEN_BOOTSTRAP}${API_HELPER}${CONTROL_WALK}
out = {"safe": SAFE, "applied": [], "cleared": [], "rejected": [], "saved": False,
       "error": None, "facts": STATE.get("facts"), "notes": NOTES}
if not SAFE:
    return out

name = ARGS["peripheral"]
if not dev.ModuleList.ContainsKey(name):
    out["error"] = "this device has no peripheral called %s" % name
    return out

mod = dev.ModuleList[name]
macros = _macros_of(mod, name)
live = []
for macro_name, mc in macros:
    if mc is None:
        continue
    try:
        api("GetSetting", [mc])
    except Exception:
        pass
    acc = []
    _walk(mc, 0, acc)
    seen = {}
    for ctrl, kind in acc:
        key = macro_name + "." + _asc(ctrl.Name)
        n = seen.get(key, 0)
        seen[key] = n + 1
        live.append((macro_name, _asc(ctrl.Name), n, ctrl, kind))


def _clear_siblings(target, label):
    """Uncheck the other radios sharing this one's parent.

    WinForms applies mutual exclusion only once a control has a window handle,
    and a headless one never gets one -- so both ends of a pair stay checked and
    SaveSetting throws "an item with the same key has already been added".
    Walks Parent.Controls rather than keying groups by id(Parent): every
    attribute access returns a fresh wrapper with its own id, which made an
    id-keyed version silently clear nothing.
    """
    parent = target.Parent
    if parent is None:
        return
    for sib in parent.Controls:
        if str(sib.GetType().Name) != "RadioButton":
            continue
        if sib is target:
            continue
        try:
            if sib.Checked:
                sib.Checked = False
                out["cleared"].append(label + " -> cleared " + _asc(sib.Name))
        except Exception:
            pass


for req in ARGS["controls"]:
    want_macro = req.get("macro")
    want_name = req["control"]
    want_index = req.get("index", 0)
    value = req["value"]
    label = (want_macro + "." if want_macro else "") + want_name + "[" + str(want_index) + "]"

    match = None
    for macro_name, cname, idx, ctrl, kind in live:
        if cname != want_name or idx != want_index:
            continue
        if want_macro and macro_name != want_macro:
            continue
        match = (macro_name, ctrl, kind)
        break

    if match is None:
        out["rejected"].append({"control": label, "reason": "no such control on this peripheral"})
        continue

    macro_name, ctrl, kind = match
    try:
        if kind == "list":
            items = [_asc(ctrl.Items[i]) for i in range(ctrl.Items.Count)]
            picked = -1
            for i in range(len(items)):
                if items[i].strip() == str(value).strip():
                    picked = i
                    break
            if picked < 0:
                out["rejected"].append({"control": label,
                                        "reason": "no item reads %s" % value,
                                        "offered": items})
                continue
            before = _asc(ctrl.Text)
            ctrl.SelectedIndex = picked
            out["applied"].append({"control": label, "from": before, "to": _asc(ctrl.Text)})
        elif kind == "checkable":
            before = str(bool(ctrl.Checked))
            want = str(value).strip().lower() in ("true", "1", "yes", "on", "checked")
            ctrl.Checked = want
            if want and str(ctrl.GetType().Name) == "RadioButton":
                _clear_siblings(ctrl, label)
            out["applied"].append({"control": label, "from": before, "to": str(bool(ctrl.Checked))})
        else:
            before = _asc(ctrl.Text)
            ctrl.Text = str(value)
            out["applied"].append({"control": label, "from": before, "to": _asc(ctrl.Text)})
    except Exception:
        out["rejected"].append({"control": label,
                                "reason": traceback.format_exc().splitlines()[-1][:160]})

if not out["applied"]:
    return out

try:
    for macro_name, mc in macros:
        if mc is not None:
            api("SaveSetting", [mc])
    api("SaveModule", [mod, True])
    project.Save()
    out["saved"] = True
except Exception:
    out["error"] = traceback.format_exc().splitlines()[-1][:200]

return out
`;
