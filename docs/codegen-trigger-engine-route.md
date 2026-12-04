# Code Generator Trigger: the Engine Route

> ✅ **This route succeeded, and it has already shipped.** This document is a record of the investigation process, written before the live run,
> so the state described at the end of the document (§6 "the path has been fully mapped out, not yet run" and §7 "next steps") **is now stale**.
> For the conclusion, the approach, and the shipped version's safety gate, see [`codegen-trigger-conclusion.md`](codegen-trigger-conclusion.md);
> the tool is `csplus_generate_code`.

Created: 2026-08-04
Method: **read-only reflection + a homemade IL disassembler** against CS+'s .NET assemblies (no decompiler available, the disassembler is written in
`scratchpad/csi.ps1`). **`CubeSuite+.exe` / `CubeSuiteW+.exe` was never launched at any point.**

Marker legend:

- ✅ **IL-verified** — read directly from the method's IL, the statement can be checked instruction by instruction
- 🟡 **Inferred** — deduced from .NET Framework semantics or call relationships, not measured live inside a CS+ process
- ⬜ **Untested** — requires an actual `/ps` run to know

---

## 0. The conclusion, up front

**The earlier investigation targeted the wrong engine.** RL78/G13 (R5F100LE) uses the **first-generation `CodePart`**,
not `CodePart2`. This explains why the bootstrapped `DeviceTC` was empty, and
`PrjCompiler` was `CC78K0R` — that is the default value from the other tree.

| Question | Answer |
|---|---|
| How does the engine get hold of a project? | CS+'s core calls `IToolManager.Load(Project)` → `CodePartManager.Load(Project)` when opening a project |
| Why can't the console build get it? | `CodePartManager.Load`'s **first IL instruction** is `if (SystemManager.CuiMode) return;` |
| Can this path be driven from `/ps`? | **Not the original path.** But every step under `Load` is public, so it can be rebuilt around it |
| Can the engine be made to report the correct device and module list? | **Yes, and it doesn't need CS+'s Project object** (see §4) — pending a live run to confirm |
| Can code generation be triggered unattended? | Technically there is a complete no-GUI path (§5), **but it has not been run live yet**, and there is one real blocker (§5.3) |

---

## 1. Two Code Generators, not one

There are two unrelated trees under `Plugins/`:

| | `Plugins\CodePart` (1st generation) | `Plugins\CodePart2` (2nd generation) |
|---|---|---|
| Assemblies | `CodePart.dll` `CodeCommonLibrary.dll` | `CodePart2.dll` `CodeGeneratorEngine.dll` `CubeSuitePlugin.dll` |
| Architecture | In-house MVC (`MVCManager` / `MVCModel` / `MVCControl`) | SharpDevelop-style AddInTree (`.addin` declaration files) |
| Engine object | `DeviceTC` (one DLL per device) | `IProject` + `ProjectService` |
| Supported devices | RL78 **F12 F13 F14 F15 G12 G13 G14 G1A I1A L12** | RL78 F1E G10 G11 G1C G1D G1E G1F G1G G1H H1D I1B I1C I1D I1E L13 L1A L1C, RX, RZ |
| Class behind the trigger button | `MVCExtension.MainMenuView.codePartTool_GenerateCode` | `Command.GenerateAllFilesCommand` |

✅ IL-verified: `Plugins\CodePart\RL78G13\Entry.xml` exists, and there is **no** RL78G13 under
`Plugins\CodePart2\Addins\Devices\`. The root element of the CG block inside the fixture's `.mtpj` is exactly `<RL78G13>`.

Contents of `Plugins\CodePart\RL78G13\` (one DLL per peripheral):

```
DevRL78G13.dll  7.0MB   the device itself
Entry.xml        32KB   device index (ProjectKind / CompilerKind / chip list)
AdRL78G13.dll  DmaRL78G13.dll  IicaRL78G13.dll  IntervalTMRL78G13.dll
IntpRL78G13.dll  KeyRL78G13.dll  LvdRL78G13.dll  PclbuzRL78G13.dll
PortRL78G13.dll  RtcRL78G13.dll  SauRL78G13.dll  SystemRL78G13.dll
TauRL78G13.dll  WdtRL78G13.dll
```

**The earlier guess that "the schema is baked into CodeGeneratorEngine.dll's embedded resources" was wrong** —
for G13, the legal names and value ranges for peripheral settings live in these `*RL78G13.dll` files and `Entry.xml`.

---

## 2. The engine's real path to getting hold of a project

### 2.1 The full chain (✅ IL-verified)

```
CS+ opens the .mtpj
  → (Ide.dll's tool framework) IToolManager.Load(Project)
      → RenesasElectronics.MicomTool.CodePart.CodePartManager.Load(Project project)
          ┌── if (SystemManager.CuiMode) return;      ← ★ this is where it breaks
          │
          ├── FilterCGData(project)
          ├── DeviceTC.LoadDevices()
          ├── device = DeviceManager.Instance.GetTool(project)
          ├── foreach helper in GetAvailableHelpers(PlatformManager.GetPlatform(project),
          │                                          device.DeviceName)
          │     cgName = DeviceTC.GetDeviceName(device.DeviceName)
          │     if (CPProjectManager.Instance.GetProjectAdapter(project, cgName) != null)
          │         base.Load(project)     // AbstractToolFactoryManagerBase<H,T>.Load
          │             → CodePartTool.Load(Project)          [protected]
          │                 → project.RestoreProjectData(ClassGuid)
          │                 → GetProjectData(project, toolData)
          │                 → CodePartTool.Load(Project, SerializableProjectData)
          │                       ownerProject = project
          │                       codePartToolData = toolData
          └──       base.Save(project)
```

What actually turns the data **into the engine model** afterward is `CodePartTool.Active()` (when the user switches to the CG panel):

```
CodePartTool.Active()                                       ✅ IL-verified
  xml = XmlDocument(codePartToolData[ClassGuid]["CodeGenerator"])
  if (IsSameChipName(ownerProject, xml)) {
      initializeViewList()                 // builds 9 views; MainMenuView subscribes to GenerateCode among them
      mvcManager = new MVCManager(new MVCControl(new MVCModel()))
      mvcManager.AddViewProvider(this)
      mvcManager.Initialize()
      mvcManager.Run()
      ownerProject.StoreProjectData(...)
      OnProjectLoaded()                    // → MainMenuView.loadedProject() is where the model is actually built
  }
  PanelCreatorCodePart.Instance.ShowTool(this)   // ← pure GUI
```

### 2.2 Exact signatures

| Type | Assembly | Members |
|---|---|---|
| `RenesasElectronics.MicomTool.SystemManager` | `Ide.dll` | `static public bool CuiMode { get; }` (**no setter**, backing field `static private bool cuiMode`) |
| `RenesasElectronics.MicomTool.Projects.ProjectManager` | `Ide.dll` | `static public ProjectManager Instance { get; }`, `public Project CurrentProject { get; set; }`, `public Project ActiveProject { get; set; }` |
| `...CodePart.CodePartManager` | `CodePart.dll` | `static public CodePartManager Instance { get; }` (**lazily new'd, doesn't need the plugin to start**), `public void Load(Project)`, `protected void NotifyNewTool(Project)` |
| `...CodePart.CodePartTool` | `CodePart.dll` | `public void CreateProject(Project)`, `protected void Load(Project)`, `public void Active()`, `public void Generate()`, `public Project OwnerProject { get; }` |
| `...CodeGenerator.Common.DeviceTC` | `CodeCommonLibrary.dll` | `static public void LoadDevices()`, `static public DeviceTC CreateDevice(string)`, `static public bool SelectDevice(string)`, `static public DeviceTC Instance { get; set; }`, `public string PrjCompiler { get; set; }`, `public bool FindAllMacros()`, `public Dictionary<,> ModuleList { get; }`, `public ModuleControl GetModuleRaw(string)` |
| `...CodePart.Projects.CPProjectManager` | `CodePart.dll` | `static public CPProjectManager Instance { get; }`, `public AppliletProjectAdapterBase GetProjectAdapter(object, string)`, `public void InitializerProject(AppliletProjectBase, Project)` |
| `...Common.Projects.AppliletProjectManagerBase` | `CodeCommonLibrary.dll` | `public AppliletProjectBase GetProject(AppliletProjectKindBase, DeviceTC, CodeCompiler, XmlDocument, string projectPath, string projectName)`, `public List<AppliletProjectAdapterBase> ProjectAdapters { get; }` |
| `...MVCBase.MVCModelBase` | `CodeCommonLibrary.dll` | `public void SetProject(AppliletProjectBase)`, `public void GenerateCode()`, `public bool CheckInputModule(string, bool)` |
| `...MVCBase.AbstractCommoandBase` subclasses | `CodeCommonLibrary.dll` / `CodePart.dll` | `public void Excute(IMVCModel model)` (the spelling `Excute` is in the original source) |

### 2.3 The `CuiMode` gate

✅ IL-verified: **6** methods carry this gate — ⚠️ **in the two assemblies that were scanned**, not "in all of CS+":

| Assembly | Method | Behavior |
|---|---|---|
| `CodePart.dll` | `CodePartManager.Load(Project)` | `if (CuiMode) return;` **instruction 0** |
| `CodePart.dll` | `CodePartManager.NotifyNewTool(Project)` | same as above |
| `CubeSuitePlugin.dll` | `CodePart2Manager.Load(Project)` | same as above |
| `CubeSuitePlugin.dll` | `CodePart2Manager.NotifyNewTool(Project)` | same as above |
| `CubeSuitePlugin.dll` | `CodePart2Manager.Instance_ActiveProjectChanged` | same as above |
| `CubeSuitePlugin.dll` | `CodePart2FactoryHelper.IsAbleToUseDevice` | `if (CuiMode) return false;` |

In other words, **Renesas deliberately turns off Code Generator in the console build**, the same for both generations.
This isn't "not implemented", it's "explicitly blocked". ~~`/lp CodePart` and `/lpall` are guaranteed to be useless — the gate is in the
manager, not in the plugin loader.~~

> ⚠️ **Two scoping corrections** (2026-08-17).
>
> **"6 methods in all of CS+"** is the count the tool returned for the two
> assemblies it was pointed at. This file's own appendix gives the invocation:
> `.\csi.ps1 -Assemblies CodePart,CubeSuitePlugin -Callers 'SystemManager::get_CuiMode'`.
> Six is right for those two; the other ~2,490 DLLs under `CS+\CC` were not
> scanned, so **do not read this as an inventory of every `CuiMode` gate in the
> product.**
>
> **"Guaranteed to be useless"** was never tried for `CodePart`. The two flags
> were tried only against **`CodePart2`**, where they failed for an unrelated
> reason — `CodePart2Plugin` has no parameterless constructor. The inference is
> also not airtight: loading the plugin would have run `CodePartPlugin.startCore()`,
> whose effects this project has separately never measured. It is very likely
> useless; it is not *guaranteed*, and nothing depends on the difference now that
> the engine route works.

`CuiMode` has no setter, but the backing field `SystemManager.cuiMode` is a `static private bool`
(not `readonly`), 🟡 and can be flipped from IronPython with `FieldInfo.SetValue(None, False)`.
**But this is not recommended**: `CuiMode` is read by a large amount of other code in `Ide.dll` (message boxes, panels,
licensing, shutdown flow); flipping it mid-run effectively makes the console process pretend to be a GUI, with uncontrolled side effects.
The §4/§5 routes below **don't need to touch it at all**.

---

## 3. Answers to three key questions

### 3.1 Who subscribes to `CodePartTool.Generate()`? Is it a WinForms panel?

**✅ IL-verified: the sole subscriber is `MVCExtension.MainMenuView`, and it is not WinForms.**

The entire contents of `CodePartTool.Generate()`:

```
public void Generate() {
    if (STAThreadInvokeUtility.InvokeRequired) {
        STAThreadInvokeUtility.SafeThreadCall(new Action(this.Generate));
        return;
    }
    if (this.GenerateCode != null)
        this.GenerateCode(this, new ProjectEventArgs(this.ownerProject));
}
```

Scanning IL across the whole of `CodePart.dll` + `CodeCommonLibrary.dll` for `CodePartTool::add_GenerateCode`,
**there is exactly one call site**: `MVCExtension.MainMenuView..ctor(CodePartTool tool)`.

Type hierarchy (✅ IL-verified):

```
MainMenuView   : MVCViewBase : System.Object        ← not a control
IDEFormView    : MVCViewBase : System.Object
ProjectTreeView: MVCViewBase : System.Object
PropertyView   : MVCViewBase : System.Object
PinConfigView  : MVCViewBase : System.Object

MacroView        : MacroViewBase        : MVCViewControlBase : System.Windows.Forms.UserControl
FileView         : FileViewBase         : MVCViewControlBase : UserControl
FileTreeView     : FileTreeViewBase     : MVCViewControlBase : UserControl
MacroToolMenuView: MacroToolMenuViewBase: MVCViewControlBase : UserControl
```

So:

- **The subscriber that generates code is itself a plain object, it does not need a GUI.**
- But `CodePartTool.initializeViewList()` (inside `Active()`) **also** `new`s up 4
  `UserControl`s; and the last line of `Active()` is `PanelCreatorCodePart.Instance.ShowTool(this)`,
  which is the actual GUI call.
- **And there's no need to go through this at all.** What `MainMenuView.codePartTool_GenerateCode` does is:

```
InvokeCommand(new GeneratingCodeCommand(new NotifyIngArgument(null)));   // error check, cancellable
if (!arg.Cancel) {
    InvokeCommand(new GenerateCodeCommandWithoutErrorCheck());           // actually writes the files
    InvokeCommand(new SetBuildToolPropertyCommand(codePartTool, null));  // registers the generated files with the build tool
}
```

And `AbstractCommoandBase.Excute(IMVCModel)` is **public**, `MVCModelBase.SetProject` /
`GenerateCode` are also **public**. So the entire view layer can be skipped:

```python
model = MVCModel()                       # no GUI, MVCModelBase : System.Object
LoadProjectCommand(appliletProject).Excute(model)
GenerateCodeCommandWithoutErrorCheck().Excute(model)
```

The IL of `GenerateCodeCommandWithoutErrorCheck.Excute(model)` does exactly two things:
`model.SelectedProject()`, then `((ICodePartModel)model).GenerateCodeWithoutErrorCheck()`.

**Answer: no WinForms panel is needed.**

### 3.2 Does `SafeThreadCall` need an STA UI thread? Does `/ps` have one?

**✅ IL-verified: no, provided it's the same thread.**

```
CodePartTool..cctor()                                   ← the type's static constructor
    FormatVersion = new Version("1.0")
    STAThreadInvokeUtility.ControlThreadStart(
        new STAThreadCaller(new System.Windows.Forms.Control()))

STAThreadCaller..ctor(Control ctl) { invokeCtrl = ctl; ctl.CreateControl(); }
STAThreadInvokeUtility.InvokeRequired => threadCaller.InvokeRequired
                                      => invokeCtrl.InvokeRequired
STAThreadInvokeUtility.SafeThreadCall(Action m) => threadCaller.Invoke(m, new object[0])
                                                => invokeCtrl.Invoke(m, args)
```

Key points:

1. `threadCaller` is not installed by the GUI, it is installed by **`CodePartTool`'s static constructor**.
   Whoever first touches the `CodePartTool` type is the thread the `Control` gets built on.
   In a `/ps` script, that's the script thread itself.
2. 🟡 This `Control` has no parent and is not visible; `Control.CreateControl()` does not actually create a
   window handle; `InvokeRequired` returns `false` on a `Control` with no handle and no parent
   (.NET Framework semantics). → `Generate()` executes in place directly, **no marshaling, no stalling**.
3. So there is **no need** to open your own STA thread. Conversely, if you really did call it from a separate thread,
   `Control.Invoke` would require the original thread to have a message loop — the console build doesn't have one — **that's what would deadlock**.
   **So: everything has to happen on `/ps`'s main script thread, don't open a new one.**
4. If you go through the `Excute(model)` route from §3.1, `Generate()` never gets called at all,
   and `STAThreadInvokeUtility` isn't involved at all.

⬜ Point 2 is a behavioral inference about the .NET Framework; the probe script will measure it live (the `STAThreadInvokeUtility` step).

### 3.3 How does `CodePartManager.Instance` become non-null? Does `GetTool(project)` return anything?

✅ IL-verified:

```
static CodePartManager Instance {
    get { if (manager == null) manager = new CodePartManager(); return manager; }
}
```

**Lazily constructed, doesn't need the plugin to start, doesn't need `CodePartPlugin.Instance`.**
Reading `CodePartManager.Instance` directly from `/ps` will construct it.

But its constructor subscribes to events on three singletons: `ActivateItemManager.Instance`, `ProjectManager.Instance`,
and `CPCommandProcessor.Instance`. ⬜ Whether these three are ready yet in the console build is untested
(the probe script's step 6 will check this).

`GetTool(Guid/Project)` looks up `AbstractToolFactoryManagerBase.MapFromProjectToTool`,
and that table is **only** written to by `Load` / `SetToolToProject`, both of which sit behind the `CuiMode` gate.
🟡 **So `GetTool(project)` is guaranteed to return null in `/ps`.** This path is a dead end, it has to be routed around.

CS+'s `Project` object itself **is obtainable**: `ProjectManager.Instance.CurrentProject`
is a public property (✅ IL-verified), unrelated to `/ps`'s `project` global, obtainable directly via reflection.

---

## 4. The feasible, low-risk half: making the engine report the correct device and module list

This section **doesn't touch `CuiMode` or `CodePartManager` at all, and doesn't need CS+'s `Project` object**.

✅ IL-verified contents of `DeviceTC.LoadDevices()`:

```
if (DeviceList.Count == 0) {
    dir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)  // = Plugins\CodePart
    foreach (f in Directory.GetFiles(dir, "Entry.xml", AllDirectories)) {
        xml = new XmlDocument(); xml.Load(f);
        DeviceList.Add(new DeviceDescriptor(f, xml).DeviceName.ToLower(), descriptor);
    }
}
```

Pure file I/O, no GUI, no project, no gate.

And the `.mtpj` already stores everything the engine needs (✅ already checked against the fixture):

```xml
<Class Guid="67508d11-a84e-4956-9db4-04c1eefe9e7a">        <!-- = CodePartManager.guid -->
  <Instance Guid="67508d11-...">
    <CodePartToolManager>cb4eebec-2381-4e77-8b34-fa8cd6f33b4c</CodePartToolManager>
  </Instance>
</Class>
<Class Guid="cb4eebec-2381-4e77-8b34-fa8cd6f33b4c">        <!-- tool instance -->
  <Instance Guid="cb4eebec-...">
    <CodeGenerator>&lt;RL78G13&gt;                          <!-- root element = device family -->
      &lt;VAR&gt;
        &lt;DeviceName Name="DeviceName" Fixed="" Text="RL78G13" /&gt;
        &lt;Compiler   Name="Compiler"   Text="CCRL" /&gt;
        ...
    </CodeGenerator>
```

⚠️ Note: `DeviceName`'s `Text` is the **family** (`RL78G13`), not the part number (`R5F100LE`).
The part number is in `<ChipName>`. This is the same category of trap as rfp-cli in §1.9.

So the minimal sequence is:

```python
DeviceTC.LoadDevices()
dev = DeviceTC.CreateDevice("rl78g13")   # the key is lowercase
dev.PrjCompiler = "CCRL"
dev.Load()
dev.FindAllMacros()
list(dev.ModuleList.Keys)                # ← peripheral module list
```

⬜ **Not run live yet.** Probe script:

```
<scratchpad>\
  a022d477-e564-4a02-9585-501717d495d3\scratchpad\cg_probe_codepart.py
```

Command to run it (read-only, can run without opening a project; `/npb` is only there to give `CurrentProject` a value):

```
"C:\Program Files (x86)\Renesas Electronics\CS+\CC\CubeSuite+.exe" /ps "<scratchpad>\cg_probe_codepart.py"
```

It writes the results of 10 steps to `%TEMP%\cg_probe_codepart.json`, and also prints a copy to stdout between
`<<<CGPROBE>>>` / `<<<END CGPROBE>>>`. Each step has its own independent try/except,
so one step blowing up doesn't affect the others. It answers:

1. `sys.version` / thread apartment state
2. `SystemManager.CuiMode`, `ExecutableModuleKind`, `ProjectManager.CurrentProject`
3. Whether the `SystemManager.cuiMode` private field can be found, and whether it is `readonly`
4. Whether `CodePart.dll` / `CodeCommonLibrary.dll` can be loaded by `/ps`
5. `DeviceList` keys after `DeviceTC.LoadDevices()`
6. **`DeviceName` / `PrjCompiler` / `ModuleList` after `CreateDevice("rl78g13")`** ← the decider
7. Whether `CodePartManager.Instance` can be constructed, whether `GetTool(CurrentProject)` is null
8. Whether `CodePartPlugin.Instance` is null
9. **`STAThreadInvokeUtility.InvokeRequired`** ← the live measurement for §3.2
10. Whether `MVCModel()` can be constructed with no GUI, how many `CPProjectManager.ProjectAdapters` there are

---

## 5. The complete no-GUI generation route

### 5.1 The sequence (all ✅ IL-verified, from `MainMenuView.loadedProject` + `codePartTool_GenerateCode`)

```python
DeviceTC.LoadDevices()
xml      = <parse the InnerText of the .mtpj's <CodeGenerator> into an XmlDocument>
devName  = xml.DocumentElement.SelectSingleNode("./VAR/DeviceName").Attributes["Text"].Value.lower()
dev      = DeviceTC.CreateDevice(devName)
cplDesc  = CodeCompiler.GetCompiler(xml…SelectSingleNode("./VAR/Compiler")…Value)
adapter  = CPProjectManager.Instance.GetProjectAdapter(csProject, devName)
prj      = CPProjectManager.Instance.GetProject(
               adapter.ProjectKindDescriptor.ProjectKind, dev, cplDesc.Instance,
               xml, projectDir, projectNameWithoutExt)
CPProjectManager.Instance.InitializerProject(prj, csProject)

model = MVCModel()
LoadProjectCommand(prj).Excute(model)

arg = NotifyIngArgument(None)
GeneratingCodeCommand(arg).Excute(model)          # error check, sets arg.Cancel
if not arg.Cancel:
    GenerateCodeCommandWithoutErrorCheck().Excute(model)     # ← writes the files
    SetBuildToolPropertyCommand(tool, None).Excute(model)    # ← touches .mtpj, can be skipped
```

> 🔴 **"Can be skipped" was a guess, and it was measured to be wrong**
> (corrected 2026-08-17). §5.9 of this same file flags the step as untested with a
> guessed consequence — *"newly generated files won't automatically enter the
> build list"* — and the real consequence is worse than the guess.
>
> `c57d920` records it: **`csplus_generate_code` does not register what it
> writes.** A generated `.c` that the `.mtpj` does not list is never compiled, so
> generation "succeeds", the build "succeeds", and the new driver is simply not in
> the image — CLAUDE.md's own trap-table entry ("Edited a `.c` and the build did
> not change"). Register new files with `csplus_modify_project_files`, or do not
> skip this step.

Script: `scratchpad/cg_generate_codepart.py` (**`DRY_RUN = True` by default, stops one step before writing files**).

```
"C:\Program Files (x86)\Renesas Electronics\CS+\CC\CubeSuite+.exe" /ps "…\scratchpad\cg_generate_codepart.py" "<absolute path to the .mtpj of a disposable copy>"
```

⚠️ This script writes source files. **Only run it against a copied-out project**, do not run it directly against
`fixtures/sample-project`.

### 5.2 Why this route is far safer than the earlier CodePart2 bootstrap

The fatal flaw in the earlier route was: the engine could execute `Execute()` even with **no device** attached,
so it would generate RL78 code using the default environment (`CC78K0R`) — looking normal, actually wrong.

This route doesn't have that problem. The device and compiler **are read from the `.mtpj`'s own `<CodeGenerator>` block**
(`./VAR/DeviceName`, `./VAR/Compiler`), the same node, the same IL that the GUI reads.
If the device can't be obtained, `DeviceTC.CreateDevice` throws `DeviceException("TargetNotSupport")` outright,
it doesn't quietly fall back to a default.

### 5.3 The real blocker: `ProjectAdapters` is empty — and why

The coordinator already measured this live inside `/ps` (**on the real machine**, not inferred):

```
CodePartManager.Instance                 non-null
CPProjectManager.Instance                non-null
DeviceTC.Instance                        non-null
ProjectManager.Instance.CurrentProject   non-null (a real Project, IsCurrentProjectCompletelyPrepared = True)
/ps's global project                     just a PipExecutor shell, contains no Project

CodePartManager.Instance.GetTool(prj)    -> null
CPProjectManager.Instance.ProjectMap     -> Count 0
CPProjectManager.Instance.ProjectAdapters-> Count 0
DeviceTC.Instance.DeviceName             -> None
DeviceTC.Instance.PrjCompiler            -> CC78K0R (the default value, not the project's CCRL)
DeviceTC.Instance.ModuleList             -> Count 0
```

**The root cause has been found, and it's an exploitable initialization-order problem.** ✅ IL-verified:

```
AppliletProjectManagerBase..ctor()                       // CodeCommonLibrary.dll
{
    projectAdapters = new List<AppliletProjectAdapterBase>();
    base..ctor();
    this.GetPrjectAdapters();          // callvirt -> CPProjectManager's override
}

CPProjectManager.GetPrjectAdapters()   [protected void, no parameters]   // CodePart.dll
{
    kinds = GetProjectKinds();
    // 16 adapters, one by one:
    //   a = new CPAdapter78K0() / ...CPAdapterCCRL() / CPAdapterCCRLEmpty()
    //     / CPAdapterCCRLLibrary() / CPAdapterCCRLWithRI78_V4() / ... CPAdapterR8CLibrary()
    //   if (kinds.ContainsKey(a.ProjectKindName)) {
    //       a.ProjectKindDescriptor = kinds[a.ProjectKindName].CloneProjectKindDescriptor();
    //       projectAdapters.Add(a);
    //   }
}

CPProjectManager.GetProjectKinds()     [private]
{
    dir = <the directory CodePart.dll lives in>\Projects
    AppDomain.CurrentDomain.AppendPrivatePath(@"Plugins\CodePart");
    kinds = {};
    if (Directory.Exists(dir))
        foreach (f in Directory.GetFiles(dir, "Project*.dll"))
            foreach (t in Assembly.ReflectionOnlyLoadFrom(f).GetTypes())
                if (t.BaseType.Name == "AppliletProjectKindBase")
                    kinds.Add(new AppliletProjectKindDescriptor(t.FullName, f).KindName, desc);

    foreach (dd in DeviceTC.DeviceList.Values)              // ★★★ static field
        foreach (pe in dd.GetEntry().ProjectsEntry)
            if (pe.Support("CG") && kinds.ContainsKey(pe.Name))
                kinds[pe.Name].AddDevice(dd.DeviceName.ToLower(), dd);

    foreach (k in kinds.Keys.ToArray())                     // ★★★ the fatal step
        if (kinds[k].DeviceList.Count == 0)
            kinds.Remove(k);
    return kinds;
}
```

`DeviceTC.DeviceList` is a **static** field, only `DeviceTC.LoadDevices()` populates it.

- GUI build: `CodePartManager.Load(project)` calls `DeviceTC.LoadDevices()` **before**
  it touches `CPProjectManager` (see the chain in §2.1) → `DeviceList` has content
  → every kind has a device → all 16 adapters survive → everything is normal.
- Console build: `CodePartManager.Load` `return`s at the `CuiMode` gate
  → `LoadDevices()` **never runs** → `CPProjectManager`'s constructor runs
  `GetPrjectAdapters()` while `DeviceList` is empty → **every kind's `DeviceList.Count` is 0
  → all of them get `Remove`d → `projectAdapters` never gets a single entry added** → and this result is then cached in the singleton.

In other words: **`ProjectAdapters` is empty not because "the plugin didn't start", but because
`DeviceTC.LoadDevices()` didn't run first.** This is fixable.

### 5.4 The fix: rerun `GetPrjectAdapters()`

`GetPrjectAdapters` is `protected void`, no parameters, callable directly via reflection. It **appends** to the existing
(currently empty) `List`, so it will not produce duplicate entries. The order has to be:

```python
DeviceTC.LoadDevices()                          # populate the static DeviceList first
mi = clr.GetClrType(CPProjectManager).GetMethod(
        "GetPrjectAdapters", BindingFlags.NonPublic | BindingFlags.Instance)
mi.Invoke(CPProjectManager.Instance, None)      # then rebuild the adapter list
```

(Alternative approach: set `CPProjectManager`'s `static private instance` field back to `None`,
then read `Instance` again to let the constructor rerun. Workable, but replaces the singleton — not recommended.)

### 5.5 How `CodePartTool` gets created (answer to the coordinator's question 1)

**There is no `CreateTool` / `OnProjectOpened` or anything like that.** Creation and registration are handled by the generic base:

| Member | Declaring type | Accessibility |
|---|---|---|
| `void AddFactory(H helper)` | `RenesasElectronics.MicomTool.AbstractToolFactoryManagerBase<H,T>` (`Ide.dll`) | **public** |
| `T SetToolToProject(Project project, Guid guid)` | same as above | **public** ← this is the "create and register" one |
| `T SetToolToProject(Project project, T tool)` | same as above | **public** |
| `void Load(Project project)` | same as above | **public** (the base version, **has no** `CuiMode` gate) |
| `T GetTool(Project project)` | same as above | **public** |
| `ReadOnlyCollection<H> Helpers` | same as above | internal (read the private field `factoryHelperList` instead) |
| `void Load(Project project)` | `CodePartTool` | **protected** ← call via reflection |
| `void Active()` | `CodePartTool` | **public** ← this is the step that actually builds the model |
| `Guid guid` | `CodePartFactoryHelper` | **static public field** |

`SetToolToProject(project, guid)` calls `CreateInstance()` on the helper in `factoryHelperList` that matches the guid.
And `factoryHelperList` is populated by
`CodePartPlugin.startCore()` → `CodePartManager.Instance.AddFactory(new CodePartFactoryHelper())`
(✅ IL-verified, the entire contents of `startCore` are just: three `Initialize` calls for LoggingManager / MessageBoxManager /
AccelerateManager, this `AddFactory` call, and 5 icons).

The plugin's `Start()` never runs in the console build, so `factoryHelperList` is presumably empty →
**we can just `AddFactory(CodePartFactoryHelper())` ourselves, no need to run the whole of `startCore`.**
The rest of `startCore` is only logger / messagebox / accelerator / icon, none of which relates to code generation;
`CPMessageBoxShower` in particular is something we **do not want** (it pops a dialog and stalls `/ps`).

### 5.6 When `DeviceName` / `ModuleList` get populated (answer to the coordinator's question 3)

✅ IL-verified call order:

```
CodePartTool.Active()
  xml = XmlDocument(codePartToolData[ClassGuid]["CodeGenerator"])   # from the .mtpj
  IsSameChipName(ownerProject, xml) ?
  initializeViewList()                    # builds 9 views; MainMenuView subscribes to ProjectLoaded here
  mvcManager = new MVCManager(new MVCControl(new MVCModel()))
  mvcManager.AddViewProvider(tool); Initialize(); Run()
  ownerProject.StoreProjectData(...)
  OnProjectLoaded()                       # fires the ProjectLoaded event
      -> MainMenuView.loadedProject()     # ★ where the model is actually built
           toolData  = project.RestoreProjectData(tool.ClassGuid)
           xml       = XmlDocument(toolData[ClassGuid]["CodeGenerator"])
           devName   = xml.DocumentElement.SelectSingleNode("./VAR/DeviceName")
                          .Attributes["Text"].Value.ToLower()        # -> "rl78g13"
           dev       = DeviceTC.CreateDevice(devName)                # ★ DeviceName established here
           cplDesc   = CodeCompiler.GetCompiler(
                          xml…SelectSingleNode("./VAR/Compiler")…Value)   # -> "CCRL"
           adapter   = CPProjectManager.Instance.GetProjectAdapter(project, devName)
           appPrj    = CPProjectManager.Instance.GetProject(
                          adapter.ProjectKindDescriptor.ProjectKind,
                          dev, cplDesc.Instance, xml, prjDir, prjName)
           CPProjectManager.Instance.InitializerProject(appPrj, project)  # ★ ProjectMap populated here
           InvokeCommand(new LoadProjectCommand(appPrj))                  # ★ ModuleList populated here
  PanelCreatorCodePart.Instance.ShowTool(tool)      # ← only this line is pure GUI, and it's the last line
```

So `DeviceTC`'s `DeviceName` / `PrjCompiler` / `ModuleList` are
**a byproduct of `Active()` → `OnProjectLoaded()` → `MainMenuView.loadedProject()`**,
and `loadedProject` needs `GetProjectAdapter` to return non-null — which loops right back to §5.3.

`PanelCreatorCodePart.Instance.ShowTool(this)` is the **last statement** in `Active()`,
so even if it throws, the model-building part before it **has already completed**. ⬜ Just wrap it in try/except.

### 5.7 The complete runnable sequence (answer to the coordinator's question 4)

**Yes, and the order is fixed:**

```python
import clr, System
from System.Reflection import BindingFlags
NPI = BindingFlags.NonPublic | BindingFlags.Instance

CS = r"C:\Program Files (x86)\Renesas Electronics\CS+\CC"
clr.AddReferenceToFileAndPath(CS + r"\Ide.dll")
clr.AddReferenceToFileAndPath(CS + r"\Plugins\CodePart\CodeCommonLibrary.dll")
clr.AddReferenceToFileAndPath(CS + r"\Plugins\CodePart\CodePart.dll")

from RenesasElectronics.MicomTool.Projects import ProjectManager
from RenesasElectronics.MicomTool.CodeGenerator.Common import DeviceTC
from RenesasElectronics.MicomTool.CodePart import (
    CodePartManager, CodePartTool, CodePartFactoryHelper)
from RenesasElectronics.MicomTool.CodePart.Projects import CPProjectManager

prj = ProjectManager.Instance.CurrentProject        # /ps's global project is useless, use this instead

# (1) must be done first: populate the static DeviceTC.DeviceList
DeviceTC.LoadDevices()

# (2) rebuild the project adapters (the singleton has already been poisoned by an empty DeviceList)
clr.GetClrType(CPProjectManager) \
   .GetMethod("GetPrjectAdapters", NPI) \
   .Invoke(CPProjectManager.Instance, None)
assert CPProjectManager.Instance.ProjectAdapters.Count > 0

# (3) register the tool factory (CodePartPlugin.startCore never ran)
mgr = CodePartManager.Instance
fl  = clr.GetClrType(CodePartManager).BaseType.GetField("factoryHelperList", NPI)
if fl.GetValue(mgr).Count == 0:
    mgr.AddFactory(CodePartFactoryHelper())

# (4) create and attach the CodePartTool
tool = mgr.GetTool(prj)
if tool is None:
    tool = mgr.SetToolToProject(prj, CodePartFactoryHelper.guid)   # public
clr.GetClrType(CodePartTool) \
   .GetMethod("Load", NPI, None, System.Array[System.Type]([clr.GetClrType(prj)]), None) \
   .Invoke(tool, System.Array[System.Object]([prj]))               # protected Load(Project)

# (5) build the model. The last line is a GUI call, wrap it
try:
    tool.Active()
except Exception:
    pass          # PanelCreatorCodePart.ShowTool failing is fine, the model is already built

# (6) verify — do not proceed under any circumstances if this doesn't pass
app = CPProjectManager.Instance.ProjectMap[prj]
dev = app.Device
print(dev.DeviceName, dev.PrjCompiler, dev.ModuleList.Count)
# must be  RL78G13   CCRL   > 0
```

⚠️ **Stay on `/ps`'s main script thread the whole time.** Do not open a new thread (see §3.2).

Script: `scratchpad/cg_bootstrap_codepart.py`, split into 7 stages, checked stage by stage,
**generates no code whatsoever**, and finally outputs a `SAFE_TO_GENERATE` boolean.

```
"C:\Program Files (x86)\Renesas Electronics\CS+\CC\CubeSuite+.exe" /ps "<scratchpad>\cg_bootstrap_codepart.py"
```

(The project has to be loaded by the **same** CS+ launch, otherwise `CurrentProject` is null.)

### 5.8 The safety gate (non-negotiable)

**Under no circumstances may `Generate()` / `GenerateCodeCommandWithoutErrorCheck` / `MVCModelBase.GenerateCode()` be called
before `DeviceTC` reports the real device and a non-empty `ModuleList`.**

The condition (already built into `cg_bootstrap_codepart.py` as `SAFE_TO_GENERATE`):

```
Device.DeviceName        contains "RL78G13"   (not None)
Device.PrjCompiler       contains "CCRL"      (not CC78K0R)
Device.ModuleList.Count  > 0
```

Generating while `PrjCompiler` is still stuck at `CC78K0R` produces code that **looks normal but is actually wrong** —
far worse than an outright failure. All three conditions are mandatory.

### 5.9 Other known risks

| Risk | Explanation |
|---|---|
| ⬜ `initializeViewList()` news up 4 `UserControl`s | `MacroView` / `FileView` / `FileTreeView` / `MacroToolMenuView` inherit `MVCViewControlBase : UserControl` (with Infragistics child controls). Construction itself usually doesn't need a message loop, but this hasn't been measured live |
| ⬜ Message output may pop a dialog | The generation process goes through `MessageBoxManager` / `EEHandle`. The GUI build registers `CPMessageBoxShower` (installed by `startCore`). **We deliberately don't run `startCore`**, so there's no shower — need to confirm whether it then throws (good) or NREs and hangs (bad) |
| ⬜ `SetBuildToolPropertyCommand` | Modifies `.mtpj` (registers the generated files with the build tool). The script doesn't run this by default. If it doesn't run, newly generated files won't automatically enter the build list |
| 🟡 `MVCModel..ctor` | Calls `AccelerateManager.AddItem(...)`. `startCore` didn't run → `AccelerateManager` was never Initialized, may throw |
| ✅ Overwrite behavior | Still governed by `GenerateType` (Merge / Overwrite / no output), see CLAUDE.md §1.2. This route does not change the overwrite semantics |
| ⬜ Singleton contamination | All steps act on process-wide singletons. Script ends = process ends, so nothing persists; but **don't run twice within the same CS+ launch** |

---

## 6. An honest verdict

**"Impossible" doesn't hold; "already works" doesn't hold either. Right now it's "the path is fully mapped, not yet run live".**

Broken into three parts:

| Goal | Status |
|---|---|
| Make the engine report the correct device (`RL78G13`), correct compiler (`CCRL`), non-empty module list | 🟢 **High confidence, feasible.** The blocking cause has been pinned down to a specific initialization-order problem (§5.3), the fix is only two lines (§5.4). Pending a live run of `cg_bootstrap_codepart.py` to confirm |
| Read out the complete setting names and value ranges for every peripheral (the piece missing from the earlier A1 investigation) | 🟢 Same as above. `DeviceTC.ModuleList` / `GetModuleRaw(name)` / `XmlDoc` are the answer, sourced from `Plugins\CodePart\RL78G13\*.dll` and `Entry.xml`, **not** `CodeGeneratorEngine.dll`'s embedded resources |
| Unattended triggering of "generate code" | 🟡 **The path is complete, needs no GUI, needs no STA thread, needs no touching of `CuiMode`**. Every required member is either public or reachable by reflection. Everything left is live-run risk (§5.9) |

Two earlier conclusions need correcting:

1. "**We have confirmed CS+'s Python environment has no such entry point**" — correct but incomplete.
   The Python API indeed has none, but `/ps` has a full CLR, and the engine's key entry points are all public.
   The real block is `SystemManager.CuiMode`, an **explicit code gate**,
   and it only blocks the manager layer, it can't block `DeviceTC` / `MVCModel` / commands underneath.
2. "**Guessed that the schema is baked into `CodeGeneratorEngine.dll`'s .NET resources**" — wrong for G13.
   G13 goes through the first-generation `CodePart`, and the schema is in `Plugins\CodePart\RL78G13\`.

---

## 7. Next steps (in order)

1. **Run `scratchpad/cg_bootstrap_codepart.py`** (7 stages, generates no code).
   The project must be loaded by the same CS+ launch.
2. Look at stage 3: whether `ProjectAdapters`'s `after` is > 0.
   - Yes → the ordering hypothesis holds, move on to stage 7
   - No → check whether `GetProjectKinds` fails right at `Directory.Exists(Projects)`,
     or whether `ReflectionOnlyLoadFrom` fails inside `/ps`'s AppDomain
3. Look at stage 7 and `SAFE_TO_GENERATE`.
   - `True` → both goals from §4/§6 are achieved. **First turn "reading out the peripheral schema" into a tool**
     (`DeviceTC.ModuleList` / `GetModuleRaw`), which alone resolves the open question from the A1 investigation,
     and writes no files at all
   - `False` → stop. Do not attempt to generate
4. Only once `SAFE_TO_GENERATE == True`, try generating against a **disposable copy**
   (`cg_generate_codepart.py`, with `DRY_RUN = True` first).

**Run every attempt serially, and after each run check whether a `CubeSuite+.exe` is left behind.**

---

## Appendix: investigation tools (scratchpad)

Path prefix:
`<scratchpad>\`

| File | Purpose |
|---|---|
| `csi.ps1` | CS+ assembly inspector: `-Find` looks up types, `-Members` lists members, `-Dis` disassembles IL, `-Callers` looks up callers. A homemade IL disassembler (builds an opcode table with `System.Reflection.Emit.OpCodes` + resolves tokens with `Module.ResolveMember`). **Every ✅ marker in this document was produced with it** |
| `cg_bootstrap_codepart.py` | ★ Main script. The 7-stage sequence from §5.7, includes the `SAFE_TO_GENERATE` safety gate |
| `cg_probe_codepart.py` | Broader read-only environment probing (CuiMode / private fields / STA / MVCModel constructibility) |
| `cg_generate_codepart.py` | The generation script from §5.1 (`DRY_RUN = True` by default). **Only run it against a disposable copy** |
| `dump.ps1` / `members.ps1` / `ildis.ps1` / `refscan.ps1` / `ide.ps1` / `cp1.ps1` / `findtype.ps1` | Earlier versions, superseded by `csi.ps1` |

Usage examples:

```powershell
# find a type
.\csi.ps1 -Find 'CodePartManager'
# list members
.\csi.ps1 -Assemblies CodePart -Type 'CodePart\.CodePartTool$' -Members
# disassemble
.\csi.ps1 -Assemblies CodePart -Type 'CodePartManager$' -Dis '^Load$'
# find who calls CuiMode
.\csi.ps1 -Assemblies CodePart,CubeSuitePlugin -Callers 'SystemManager::get_CuiMode'
```
