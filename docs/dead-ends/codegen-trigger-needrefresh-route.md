# CG Trigger: the `NeedRefresh` Route

Created: 2026-08-04
Status: **Ruled out with assembly-level evidence.** Experiment scripts are prepared (not run), see §6.

> ⚠️ What's ruled out is the `NeedRefresh` **mechanism**, not "triggering generation headlessly" itself.
> The engine route succeeded the same night — so the closing line of this document, "triggering code generation still needs a human to press the button in the GUI once,"
> **no longer holds**. See [`../codegen-trigger-conclusion.md`](../codegen-trigger-conclusion.md).

---

## 0. One-line conclusion

The `.mtpj`'s `NeedRefresh` attribute is **not** a "please regenerate the code" flag — it's
"this peripheral's settings have been dirtied by a change to some other peripheral, please draw a warning icon on it in the project tree."

It has only **4 consumers** in the whole of CS+, of which 3 turn it into an icon GUID,
and the 4th just writes it back to the `.mtpj` unchanged. **No path generates code because of it.**

More to the point: the very first thing `MVCModelBase.GenerateCode()` — the actual code-generation entry point — does
is call `CheckModuleInput()`, and `CheckModuleInput()` **recomputes and overwrites** `NeedRefresh`.
In other words, even setting it to `True` in the `.mtpj` gets overwritten before any generation ever happens.

---

## 1. Investigation method (reproducible)

`NeedRefresh` exists in two encodings inside .NET assemblies, and they have to be searched for separately:

| Encoding | Lives in | Meaning |
|---|---|---|
| UTF-8 | `#Strings` metadata heap | **Identifiers** (type/method/property/field names) |
| UTF-16LE | `#US` user-string heap | **String literals** (`ldstr "NeedRefresh"`) |

Full-tree scan (7,953 `.dll` / `.exe` / `.xml` / `.addin` files) results:

- The UTF-16 literal `"NeedRefresh"` appears in **exactly 1 place** in all of CS+: `Plugins\CodePart\CodeCommonLibrary.dll`
- UTF-8 identifiers are scattered across three trees: `CodePart\`, `CodePart2\`, `CodeGeneratorRH850\`
- **`Ide.dll` has no `NeedRefresh` at all** → CS+'s core IDE never touches this attribute

RL78/G13 goes through **CodePart (first generation)**, not CodePart2
(`Plugins\CodePart\RL78G13\` has `DevRL78G13.dll` / `SauRL78G13.dll` / `TauRL78G13.dll`;
CodePart2 only covers RL78F1E, G10, G11, G1C… and RX). So everything below is scoped to CodePart gen-1.

No decompiler (ILSpy / dnSpy / ildasm) is installed locally, so this was done instead with
`Assembly.LoadFrom` + `MethodBody.GetILAsByteArray()` + `Module.ResolveMember()` — a self-written
IL disassembler and reverse call-graph builder. The scripts are left in
`<scratchpad>\ILScan.cs`, `common.ps1`, `xref.ps1`, `dump*.ps1`.

---

## 2. The full lifecycle of `NeedRefresh`

### 2.1 Read in (project open)

```
DeviceTC.GetModule(String) / GetModuleRaw(String) / GetModuleWithMacro(String)
  └─ DeviceTC.GetModuleStatus(ModuleControl)
       ├─ DeviceTC.GetModuleNeedRefreshStatus(XmlNode)
       │     └─ DeviceTC.checkNodeAttribute(node, "NeedRefresh", true, false)
       │            attribute absent  → returns false (the 4th parameter is the default)
       │            attribute present → Boolean.Parse, then compared against true
       │            Parse throws      → treated as true
       └─ ModuleControl.NeedRefresh = <the result above>
```

`ModuleControl` is a subclass of `System.Windows.Forms.UserControl` (it has a `TabControl`,
`tbcMacroCtrl_SelectedTabChanged` — an Infragistics event handler).
That is: merely reading `NeedRefresh` into memory already requires the peripheral panel's WinForms controls to exist.

### 2.2 Written back (project save)

```
DeviceTC.SaveStstus()            ← a typo in the original source, not a transcription error
  └─ DeviceTC.SaveModuleStatus(ModuleControl)
       └─ DeviceTC.SaveModuleNeedRefreshStatus(XmlNode, Boolean)
              XmlNode.Attributes["NeedRefresh"].Value =
                  value.ToString(CultureInfo.InvariantCulture)
              (if the attribute doesn't exist: CreateAttribute + Append)
```

This explains why all 12 peripherals in the fixture carry `NeedRefresh="False"`:
the device template itself has no such attribute (see §3) — CS+ adds it one by one when saving.

### 2.3 Who sets it to True

| Setter | When | Nature |
|---|---|---|
| `MVCModelBase.CheckModuleInput(ModuleControl, Boolean)` | **Every input validation** (including at the start of `GenerateCode()`) | Recompute and overwrite |
| `MVCModelBase.PrjVariable_VariableChanged(Object, VariableChangedEventArgs)` | A project variable changes (clock, pin, …) | Cascading invalidation |
| `ModuleControl.tbcMacroCtrl_SelectedTabChanged(...)` | **User switches tabs in the peripheral panel** | Pure GUI |
| `DeviceTC.RefreshModule(ModuleControl, Boolean)` | Cleared to false when module settings are reloaded | — |

`CheckModuleInput`'s actual logic (recovered from IL):

```csharp
if (device.CheckModuleInput(module, true)) {
    module.NeedRefresh = !device.CheckNeedRefreshMacro(module);   // note 1
    return true;
} else {
    module.NeedRefresh = true;      // input has an error → flag it unconditionally
    return false;
}
```

> Note 1: `DeviceTC.CheckNeedRefreshMacro(module)` returns true when **every** macro needs no refresh
> (it returns false the moment any single `MacroControl.NeedRefresh == true`).

### 2.4 Who consumes it — only these 4 places

| Consumer | Assembly | What it does |
|---|---|---|
| `DeviceTC.SaveModuleStatus(ModuleControl)` | CodeCommonLibrary | Writes it back to the XML unchanged |
| `MacroView.activeProjectItem(ModuleControl)` | CodePart | `NeedRefresh ? ShowErrorModuleIcon(usage) : ShowModuleIcon(usage)` |
| `ProjectTreeView.loadTree(DeviceTC)` | CodePart | `ProjectItem.ProjectTreeImageGuid = NeedRefresh ? ShowErrorModuleIcon(...) : ShowModuleIcon(...)` |
| `ProjectTreeView.IUpdateModuleNeedRefresh.Update(IMVCModel, NotifyArgument)` | CodePart | Same as above, event-driven version |

**All three consumers' only output is an icon GUID.** There is no fifth.

This lines up with the official documentation — `docs/chm/CodeGenerator/Output/cg_P_ProjectTree.html`:

> The problem occurs on the settings became the manipulation to the other
> peripheral function node influences.

That "problem" icon is exactly what gets drawn when `NeedRefresh == true`.

### 2.5 `IUpdateModuleNeedRefresh` is an observer interface, not a trigger

The `ldtoken IUpdateModuleNeedRefresh` pattern that shows up in
`ActiveModuleCommand` / `ResetModuleCommand` / `SaveModuleCommand` /
`ModuleNeedRefreshCommand` / `MVCModelBase.saveProject` / `saveAsProject` /
`SetProject` / `GetReport` / **`GenerateCode`** is the same one every time:

```
ldtoken   IUpdateModuleNeedRefresh
call      Type.GetTypeFromHandle
newobj    NotifyArgument
call      MVCModelBase.NotifyObservers        // "tell every view of this kind to redraw its icon"
```

**It's a post-generation notification to redraw the UI, not something that decides whether generation happens.**

---

## 3. The truth about `Prepared` (also not what we're looking for)

`Prepared` has **exactly one consumer** in the whole CodePart tree:

```csharp
// DeviceTC.GeneratePreparedModule()
foreach (XmlNode n in xroot.SelectNodes("./MACRO/*[@Prepared=\"true\"]"))
    GetModule(n.Name);        // pre-instantiate the ModuleControl for these peripherals
```

That means "when the project opens, pre-build the panel objects for just these peripherals" — nothing to do with code generation.

And it isn't even project state at all — it's **copied straight from the device template**.
Extracting `DevRL78G13.dll`'s embedded resource
`RenesasElectronics.MicomTool.CodeGenerator.MacroForm.RL78G13.xml` (153,879 bytes) and comparing:

| | Template `RL78G13.xml` | fixture `.mtpj` |
|---|---|---|
| `Prepared="true"` | CGC, PORT, WDT, LVD | CGC, PORT, WDT, LVD (**identical**) |
| `NeedRefresh` | **0 occurrences** | 12 occurrences (all `False`) |

`Prepared` is hardcoded by Renesas in the device definition; changing it only makes CS+ build more or fewer WinForms controls.

---

## 4. The very idea of "does this need regenerating" doesn't exist

Every possible "staleness detection" mechanism was also hunted down, and all of them came up empty:

- `CodeCommonLibrary.dll` and `CodePart.dll` contain **not a single reference** to
  `File.GetLastWriteTime` / `GetCreationTime` / `MD5` / `SHA1` / `ComputeHash`
  → no timestamp comparison, no hash comparison
- No string literal for a `.cgtmp` file or any cache file
- `MVCModelBase.GenerateSourceCode()` is **unconditional**:
  `PreGenerateCode()` → `GetSourceCode()` → output → `PostGenerateCode()`
  → notify `IUpdateGenerateSourceCode`. There's no "skip if this file hasn't changed" branch anywhere in the middle
- `CodePartTool.OnProjectLoaded()` only raises the `ProjectLoaded` / `PostProjectLoaded`
  events — **it never touches `NeedRefresh`, and never touches any generation path either**

Code generation happens **exactly one way**: some `Command` object gets executed.

```
GenerateCodeCommand.Excute(IMVCModel)                    → IMVCModel.GenerateCode()
GenerateCodeCommandWithoutErrorCheck.Excute(IMVCModel)   → ICodePartModel.GenerateCodeWithoutErrorCheck()
MacroToolMenuView.utmMacro_ToolClick(...)                → the panel toolbar button
CodePartTool.Generate()                                  → raises the GenerateCode event (see §7)
```

And the first line of `MVCModelBase.GenerateCode()`:

```
IL_0002  ldfld     MVCModelBase::activeModule
IL_0008  callvirt  MVCModelBase::CheckModuleInput      // ← this is where NeedRefresh gets recomputed
IL_0012  ldstr     "GenereateCodeWithError"            // on failure, jumps here and returns immediately
```

It also only ever handles `activeModule` — that is, **only the one peripheral panel currently selected**.

---

## 5. Corroborating evidence from the CHM documentation

Scanned all 8 CHM sets (2,971 articles):

- `NeedRefresh` — **0 hits**; the `.mtpj` format is undocumented from end to end
- **`refresh` does not appear a single time** anywhere under `CodeGenerator/`
- `cg_Functions-2.html`'s standard workflow lists "output the source code" as the **6th manual step**
- `cg_Functions-9.html`: "Output the source code … **by pressing the button on the
  Peripheral Functions panel**," and `cg_P_CodePreview.html` emphasizes that register values
  "are calculated and finalized **when the source code is generated
  (when the button on the Peripheral Functions panel is pressed)**"
- `po_function_command.html`'s complete command-line option table
  (`/bb /br /bcb /bc /bol /odp /cve /np /npall /lp /lpall /lang /noproj /nrs /ps`)
  **has no option for generating code at all**
- The whole PythonConsole set has **0** hits for "Code Generator" / "Design Tool"
- Of the message catalog, Code Generator only has 3 Question-class messages (`Q0404000/1/2`),
  and there's **no message anywhere for "ask whether to generate code when the project opens"**
- There are, conversely, two M-level messages that explicitly say "...**please regenerate the code yourself**,"
  which amounts to official acknowledgment that this step is manual

One reservation: CS+ has two more manuals that weren't extracted locally
(Pin Configurator / Code Generator Pin View, Code Generator API Reference),
though they have nothing to do with the `.mtpj`'s internal attributes.

---

## 6. The decisive experiment (written, not yet run)

Even though the evidence is already solid, the unattended experiment was prepared anyway so the conclusion would have empirical backing.

### Location

> ⚠️ **The scripts are gone** (checked 2026-08-17). That scratchpad directory
> survives but now holds only `backup-.../` and `proj/` — `setup.ps1`, `probe.py`
> and `verify.ps1` are all missing, as is every `.ps1` at the scratchpad root.
> Session scratchpads are not storage. The descriptions below are enough to
> rebuild from, and that is now their only use; **anything worth re-running
> belongs in `tools/`.**

```
<session scratchpad>\cg-needrefresh\
    setup.ps1      Step 1: create a disposable copy, back it up, flip NeedRefresh, sabotage the generated files, record a baseline
    probe.py       Step 2: the IronPython 2.7 probe that runs inside CS+ (read-only, never Saves)
    verify.ps1     Step 3: compare and print the verdict
```

### What `setup.ps1` does

1. Copies the whole of `fixtures/sample-project` to `…\cg-needrefresh\proj` (**the original fixture is left untouched**)
2. Backs up `.mtpj` / `.mtsp` / `.rcpe` / `<stem>.<user>.mtud` to `backup-<timestamp>\`
   (following the same rules as `src/utils/project-backup.ts`, including the double-dot naming for `.mtud`)
3. Flips all 12 `NeedRefresh="False"` → `NeedRefresh="True"` (preserving the UTF-8 BOM and CRLF)
4. **Two independent sabotage signals**:
   - Overwrites `r_cg_port.c` with a single-line `CG-NEEDREFRESH-EXPERIMENT SENTINEL` comment → tests "rewrite"
   - Deletes `r_cg_cgc.c` outright → tests "recreate"
5. Records size / mtime / SHA-256 for every `r_cg_*.c/h`, `r_main.c`, `r_systeminit.c`

### Execution commands (main agent, run in sequence, no other CS+ process in between)

```powershell
$S = '<scratchpad>\cg-needrefresh'

# Step 1
powershell -NoProfile -ExecutionPolicy Bypass -File "$S\setup.ps1"

# Step 2 (the only time CS+ gets launched; ~15-20 seconds, the probe includes a 5-second wait)
& 'C:\Program Files (x86)\Renesas Electronics\CS+\CC\CubeSuite+.exe' /ps "$S\probe.py" "$S\proj\RL78_G13_Tutorial_Basic_Operation_CC.mtpj"

# Step 3
powershell -NoProfile -ExecutionPolicy Bypass -File "$S\verify.ps1"
```

⚠️ If any `CubeSuite+.exe` is left over after step 2, run `csplus_cleanup` before running step 3.
⚠️ The probe **never calls** `project.Save()`; `verify.ps1` prints the `.rcpe` size as a guardrail
(the fixture's current size is 4,699 bytes; if it was ever 149,860 bytes and has since shrunk, that means something did Save).

### Interpretation criteria

| `verify.ps1` output | Meaning |
|---|---|
| `r_cg_port.c sentinel destroyed : True` **or** `r_cg_cgc.c recreated : True` | **Hypothesis confirmed** — opening the project really does regenerate. Fully automatable. |
| Both `False` and diff is empty | **Hypothesis rejected** — `NeedRefresh` has no effect on generation behavior (expected outcome) |
| `True=12 False=0` unchanged | CS+ never saved, as expected (`/ps` doesn't auto-Save) |

`probe.py` additionally reports three things, so that "nothing happened" doesn't end up being an uninformative result:

- `codePart.assemblies` — whether `CodePart` / `CodeCommonLibrary` actually get loaded in console mode
- `codePart.DeviceTC` — whether `DeviceTC.Instance` exists, and what `DeviceName` is
- `codePart.CodePartTool` — whether `CodePartManager.Instance` is null

If even the assemblies fail to load, that simultaneously proves "the CG engine doesn't exist in console mode,"
corroborating the earlier observation (`CodePart2Plugin.Instance == null`).

---

## 7. The honest verdict

**The `NeedRefresh` route is a dead end, and not "probably" a dead end — it is mechanically impossible.**

It's a GUI icon flag. All three consumers just turn it into an icon GUID;
the fourth just writes it back to the file. The real generation entry point, `GenerateCode()`, actually
**recomputes and overwrites it on its very first line** — so the only effect of setting it to `True` in the `.mtpj`
is that the next time someone opens this project in the GUI, they'll see all 12 peripherals flying a warning icon.

`Prepared` is the same story, and even more final: it's a constant from the device template, controlling only
"whether to pre-`new` the panel controls."

There is also no timestamp/hash/cache comparison of any kind — CS+ **never judges** whether code "is stale."
Generating code is a purely imperative action, and it only happens when `Command.Excute()` is called.

### A lead picked up along the way that's more promising than NeedRefresh

`CodePart.dll`'s `RenesasElectronics.MicomTool.CodePart.CodePartTool`
(inherits `RenesasElectronics.MicomTool.AbstractToolBase`) has a **public `Generate()`**:

```csharp
public void Generate() {
    if (STAThreadInvokeUtility.InvokeRequired) {
        STAThreadInvokeUtility.SafeThreadCall(new Action(this.Generate));
        return;
    }
    if (this.GenerateCode != null)
        this.GenerateCode(this, new ProjectEventArgs(this.ownerProject));
}
```

It's more worth pursuing than the `GenerateAllFilesCommand` that was already tried, for three reasons:

1. It belongs to **CodePart gen-1** — the exact one RL78/G13 actually uses
   (Route 3 was hitting CodePart2, which is why `DeviceTC.PrjCompiler` came back as the wrong `CC78K0R`)
2. It's a tool **attached to the project** (`CodePartManager.Instance.GetTool(project)`) —
   getting hold of it means the engine has already been correctly fed with the project, with none of the
   "generates wrong code using a default device" risk
3. How to obtain it is clear: `CodePartManager.Instance.GetTool(ownerProject)`

~~But two hurdles remain unresolved:~~
- ~~`Generate()` only **raises an event** — the subscriber lives at the MVC/panel layer, and if the panel was never built there's no one listening~~
- ~~`STAThreadInvokeUtility` explicitly wants an STA UI thread; whether `/ps` console mode has one is unknown~~

> 🔴 **Both hurdles dissolved — and this was the lead the document itself called
> more promising than NeedRefresh** (corrected 2026-08-17). It is the route that
> eventually worked, parked here on two obstacles that were never real.
>
> **The subscriber is not WinForms.** A whole-assembly IL scan found
> `add_GenerateCode` has exactly one call site — `MVCExtension.MainMenuView..ctor`
> — and `MainMenuView : MVCViewBase : System.Object`. Not a `UserControl`, so no
> panel is needed and the event does have a listener headlessly.
>
> **The thread question is settled, and the answer is "it does not matter".**
> `STAThreadInvokeUtility.threadCaller` is installed by `CodePartTool`'s **static
> constructor** as `new STAThreadCaller(new Control())` — on whichever thread
> first touches the type, which is the `/ps` script thread. That `Control` is
> parentless and handleless, so `InvokeRequired` is false and `Generate()` runs in
> place. (⚠️ The corollary matters: **never open a separate thread to "get an STA
> thread"** — that makes `Control.Invoke` need a message pump the console build
> does not have, and it deadlocks.)
>
> Worth keeping in view: neither hurdle was tested before it parked the lead.
> Both were read off the type names.

`probe.py` already reports, in passing, whether `CodePartManager.Instance` is null —
once step 2 runs, we'll know whether this lead is worth chasing further.

**Until then, the earlier conclusion still stands: triggering code generation still needs a human to press the button in the GUI once.**
