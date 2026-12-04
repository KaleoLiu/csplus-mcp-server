# Code Generator Direct-Generation Route Investigation

Created: 2026-08-04
Scope: RL78/G13 (R5F100LE) + CC-RL, CS+ for CC install tree
Method: **`CubeSuite+.exe` / `CubeSuiteW+.exe` were never launched throughout.** All experiments ran inside an independent
64-bit STA `powershell.exe` child process, loading CS+'s assemblies only via `Assembly.LoadFrom` /
`ReflectionOnlyLoadFrom`.

Continues from an earlier investigation whose conclusion was
"Route 3: the engine can be started, but the project cannot be loaded" — this pass dug that route all the way to the bottom, and added two things that weren't done at the time:
**scanning every exe**, and **extracting the generation template out of every peripheral DLL**.

---

## Summary

| Sub-goal | Conclusion | Confidence |
|---|---|---|
| A-1 Is there another executable that can generate code | **No.** All 56 exes in the install tree were examined; none of them is a code generator | High (exhaustive) |
| A-2 Can the peripheral DLLs be called directly | **Partially feasible, and tested quite deep.** The device library loads, the peripheral UserControl can be built, real tags can be obtained, templates can be pulled — ~~blocked at a static service layer that only initializes when CS+'s plugin host does~~ 🔴 **see below: the route that shipped never initialises that layer** | Medium (the positive evidence is solid, the last mile isn't through) |
| B Can the output be reproduced independently | **The templates are ready-made and can be reused as-is**; but the register arithmetic that computes the template parameters is hand-written C# inside each peripheral DLL. A full rewrite is **not recommended** | High |

**Single most important finding**: the code templates are not hardcoded in C#, but stored as .NET embedded resources in
Renesas's own `[!...]` template language, and can be extracted and read in full.
Second most important: the Code Generator's implementation core is **Applilet** itself (the class names are literally
`AppliletProjectBase` / `AP2ChipEntry`), it just was never shipped as a standalone shell.

---

## I. Full executable scan

`C:\Program Files (x86)\Renesas Electronics\CS+` was scanned recursively, **56 `.exe` files** in total. Classified below.

| Category | Executable | What it is |
|---|---|---|
| CC-RL toolchain | `ccrl` `asrl` `rlink` `lbgrl` `rcclang` `rcadjuster` `rcbackrl` `rcfrt` `rcmerger` `udcollector` `ccrl_cxxlibgen` | Compile/assemble/link. Unrelated to peripheral driver generation |
| CC-RH / CC-RX / FAA | An isomorphic full set + `dspasm` `syncp_checker` | Out of scope for this project |
| CS+ IDE | `CubeSuite+.exe`(7 KB) `CubeSuiteW+.exe` `64CS.exe` `64CSW.exe` `CSLauncher.exe` `SendBreak.exe` | The first four are launcher shells / bitness adapters. **Must not be launched** |
| Emulator | `E1E20SCP.exe` `E2Lite_SCP.exe` `E2_SCP.exe` `IEQBUTL.exe` | Firmware update / self-check |
| Utility programs | `df2iodef.exe` `CcnvCA78K0.exe` `CcnvCA78K0R.exe` `Call.exe` | See below |
| IronPython | `ipy.exe` `ipy32.exe` `ipyw.exe` `ipyw32.exe` `ipyc.exe` | **A standalone IronPython 2.7 host**, see below |
| Install/update | `UpdateManager` `IntegratedUninstaller` `UpdateLibDep` `UpdateManagerUpdater(2)` | Unrelated |

Three worth explaining:

- **`Utilities\IOHeaderGenerator\df2iodef.exe`** — the name looks close, but what it generates is
  **`iodefine.h`** (register definitions expanded from the device file), not the `r_cg_*.c` peripheral drivers.
  Incidentally, that same batch of `iodefine.h` content is also embedded in `DevRL78G13.dll` under names like
  `io_r5f100le_h` (the vast majority of its 376 resources).
- **`CcnvCA78K0R.exe`** — a CA78K0R → CC-RL **source converter**, it does not generate new code.
- **`Plugins\IronPython\net45\ipy.exe`** — this was one of the experimental vehicles for this investigation.
  It's a full IronPython 2.7 host that can load CS+'s .NET assemblies **without touching CS+'s single-instance limit**.
  (What was actually used for this document in the end was PowerShell — reasons in §2.4.)

### Applilet / AP4 / Smart Configurator

**There is no Applilet / Applilet3 / AP4 / Smart Configurator / `sc_console` executable anywhere in the install tree.**
(Filename match for `applilet|ap4|smart.?config|sc_console|codegen` across the whole tree; the only hits were the
`CodeGenerator*.chm` help files and `CodeGeneratorEngine*.dll`.)

But — **the Code Generator's actual implementation is Applilet.** `CodeCommonLibrary.dll` directly contains:

```
RenesasElectronics.MicomTool.CodeGenerator.Common.Projects.AppliletProjectBase
RenesasElectronics.MicomTool.CodeGenerator.Common.Projects.AppliletProjectKindBase
RenesasElectronics.MicomTool.CodeGenerator.Common.Projects.AppliletProjectManagerBase
RenesasElectronics.MicomTool.CodeGenerator.Common.Projects.AppliletProjectAdapterBase
RenesasElectronics.MicomTool.CodeGenerator.Common.AP2ChipEntry / AP2CompilerEntry
RenesasElectronics.MicomTool.CodeGenerator.Common.AP2DeviceEntry / AP2ProjectEntry
```

That is: **Applilet2/AP4 was folded wholesale into CS+ as a plugin, but was never shipped as a standalone frontend.**
So the route of "go find an Applilet executable" is confirmed dead; but the route of "remount Applilet's engine behind a new shell"
is technically viable — that's what §2 is doing.

---

## II. Calling the generator DLLs directly

### 2.1 Relevant assemblies and dependency graph (confirmed via reflection)

RL78/G13 goes through the **first-generation `CodePart`** plugin, not `CodePart2`.
Key evidence: `WdtRL78G13.dll` references `CodeCommonLibrary 3.0.0.0` (under `CodePart`), while `CodeGeneratorEngine.dll`
(`CodePart2`) **does not reference** `CodeCommonLibrary` at all.
The two are independent engines.

```
Plugins\CodePart\
  CodeCommonLibrary.dll            Engine core (281 types): template engine, MacroControl, DeviceTC, MVCModelBase
  CodePart.dll                     CS+ plugin shell (depends on Ide.dll / BuildToolCCRL / PinConfig …)
  Resources\CommonResources.dll    ★ Global file framework templates + message resources
  CommonCompiler\RL78\CodeCCRL.dll ★ CC-RL-specific templates (r_main.c / r_systeminit.c / …)
  Projects\Project78K0R.dll        Project kind (RL78 reuses 78K0R's ProjectKind)
  RL78G13\
    DevRL78G13.dll   7.0 MB  ★ Device database + all iodefine.h
    SystemRL78G13.dll  930 KB  CGC
    TauRL78G13.dll     885 KB  TAU
    SauRL78G13.dll     936 KB  Serial (UART/CSI/IIC)
    AdRL78G13.dll      336 KB  ADC
    IicaRL78G13.dll    314 KB  IICA
    RtcRL78G13.dll      90 KB  RTC
    PortRL78G13.dll     83 KB  PORT
    WdtRL78G13.dll      83 KB  WDT
    DmaRL78G13.dll     127 KB  DMAC
    IntpRL78G13.dll     56 KB  INTP
    LvdRL78G13.dll      57 KB  LVD
    KeyRL78G13.dll      41 KB  KEY
    IntervalTMRL78G13.dll 70 KB  IT
    PclbuzRL78G13.dll   31 KB  PCLBUZ
```

### 2.2 Peripheral DLL public API (real signatures)

Using `WdtRL78G13.dll` as an example, **the entire assembly has only 5 types**, of which only two are public:

```
PUBLIC static  RenesasElectronics.MicomTool.CodeGenerator.MacroCtrl.PluginConstants
PUBLIC class   RenesasElectronics.MicomTool.CodeGenerator.MacroCtrl.Wdt
                 : RenesasElectronics.MicomTool.CodeGenerator.Common.Macro.MacroControl
```

**`Wdt` is a WinForms `UserControl`** (`MacroControl : UserControl`, implements `IMacro`).
In other words, **the "model" for a peripheral's settings is the GUI panel itself** — the settings live in RadioButtons / ComboBoxes.
`Wdt`'s own declared members:

```
.ctor()                                            ← public parameterless constructor
public  void GatherOptionByte()
public  void ShowDefault()
private void GetExtendTag(StringDictionary tags)   ← ★ this is where UI state gets converted into tags
private void GetExtendSetting(MacroSetting msetting)
private void SetExtendSettingAndPin(MacroSetting msetting, StringDictionary pinCol)
private void SetByOptionByte(VariableManager vm)
private string CalculateOptionByte()
private void GetReportInfo(MacroReport report)
Fields: rdoUsed / rdoUnused / rdoOperationEnable / rdoOperationStop /
      cmbClkSelect / cmbWinOpen / chkInterrupt / cmbPriority (…all controls)
```

**There is no `Generate` / `Output` / `WriteFile` method of any kind.** Code generation is not in the peripheral DLL —
the peripheral DLL is only responsible for "settings → tag dictionary." The actual generation flow lives in `CodeCommonLibrary`:

```csharp
// Common.Macro.MacroControl — the public parts
public StringDictionary GetTag()                                   // ★ pull out all tags for this peripheral
public MacroSetting     GetSetting()
public void             SetSetting(MacroSetting msetting, StringDictionary mpins)
public string           GetSubCode(CodeTemplate tpl, string attach)
public CodeTemplate     GetTplFile(string name)                    // ★ load the template from this assembly's own resources
public static CodeTemplate GetTplFileBy(string name, Assembly assem)
public static CodeTemplate GetTplFileBy(string name, ResourceManager resManager)

// Common.Macro.MacroSetting
public MacroSetting(string sname)
public static MacroSetting ChangeFromXML(IXPathNavigable setting)  // ★ eats the .mtpj's <SETTING> directly
public XmlNode ChangeToXML(DeviceTC device)

// Common.Template.CodeTemplate — the template engine
public CodeTemplate()
public void   Read(string text)
public string GetCode()
public string GetCode(string name)
public string GetCode(StringDictionary newtag)
public string GetSubCode(string name, string attach, StringDictionary subtag)
public bool   ContainTag(string tag)
public void   RefreshFileTag(StringDictionary etags)

// Code.File.CodeFile — assembles sub-templates into a complete file
public static string GetFile(StringDictionary ltag, CodeTemplate subtpl, string old)
public static string GetFile(StringDictionary ltag, List<CodeTemplate> subtpls, string old)
public static string FileCode(CodeTemplate codetpl, string attach)

// Code.CodeCompiler
public static bool  SelectCompiler(string comp)
public static void  SelectCompiler(CodeCompiler ncompiler)
public static CodeCompiler Instance { get; }
public CodeTemplate GetTplFile(string name, DeviceTC device)
public string GetFileName(DeviceTC device, string name)

// Common.DeviceTC — the device model
public static void     LoadDevices()
public static bool     IsValidDevice(string chip)
public static string   GetDeviceName(string chipName)   // R5F100LE -> RL78G13
public static string   GetMCUName(string chipName)      // R5F100LE -> RL78G13_64pin
public static void     SelectDeviceByChip(string chip)
public static DeviceTC Instance { get; }
public XmlDocument GetDeviceInfo(string strMCUName, string strChipName, string strChipID)
public bool        FindAllMacros()
public ModuleControl GetModuleWithMacro(string moduleName)
public StringDictionary GetModuleTag(string module, StringDictionary tag, CodeCompiler compiler)
public Dictionary<,>  GetFuncInit(CodeCompiler compiler)
public void        PreGenerateCode(CodeCompiler compiler) / PostGenerateCode(...)

// MVCBase.MVCModelBase — ★ the real "press the generate-code button"
public MVCModelBase()
public void SetProject(AppliletProjectBase paramProject)
public void GenerateCode()                     // ← public!
private void GenerateSourceCode()
private GenCodeEventArgs GetSourceCode()
private void WriteCode(string modulename, string lname, string pathname,
                       string codePath, string outname, StringDictionary mtag,
                       string oldcode, bool fileexsist)

// Common.Projects.AppliletProjectBase (abstract)
protected AppliletProjectBase(DeviceTC, string MCUName, string chipName,
                              CodeCompiler, string projectName, string projectPath)
protected AppliletProjectBase(DeviceTC, CodeCompiler, XmlDocument, string path, string name)
public XmlDocument XmlProject { get; }
// Concrete subclass: Project78K0R / Project78K0RKind in Projects\Project78K0R.dll
public AppliletProjectBase Project78K0RKind.GetProject(DeviceTC, string mcu, string chip,
                                                       CodeCompiler, string name, string path)
```

### 2.3 Tested: how far a standalone host can get

Every step below was **actually executed** (independent PowerShell child process, CS+ never launched).

| Step | Call | Result |
|---|---|---|
| 1 | `CommonResourceManager.resource = new CommonResource()` | ✅ Required. Without it, everything throws `MissingManifestResourceException` |
| 2 | `CodeCompiler.SelectCompiler(new Code.CCRL())` | ✅ `Instance.Name == "CCRL"` |
| 3 | `CodeCompiler.Load()` (non-public) | ✅ `CodeFile.StdTemplate` populated with 8 templates |
| 4 | `DeviceTC.LoadDevices()` | ✅ |
| 5 | `DeviceTC.IsValidDevice("R5F100LE")` | ✅ `True` |
| 6 | `DeviceTC.GetDeviceName / GetMCUName` | ✅ `RL78G13` / `RL78G13_64pin` |
| 7 | `DeviceTC.SelectDeviceByChip("R5F100LE")` | ✅ `Instance` = `MacroForm.DeviceRL78G13` (from DevRL78G13.dll) |
| 8 | `dev.Load()` + `dev.GetDeviceInfo("RL78G13_64pin","R5F100LE","R5F100LE")` | ✅ Returns `<RL78G13>` XML, child nodes `VAR` / `DIR` / `MACRO` |
| 9 | `XmlDoc//MACRO` | ✅ 12 peripherals: `CGC PORT INTC Serial ADC TAU WDT RTC IT PCLBUZ DMAC LVD` |
| 10 | `dev.GetFuncInit(compiler)` | ✅ `R_CGC_Create` / `R_WDT_Create` |
| 11 | `dev.GetModuleWithMacro("WDT")` | ✅ `ModuleControl`, containing 1 sub-control `MacroCtrl.Wdt` (MacroName = `WDT`) |
| 12 | `wdt.GetTag()` | ✅ **A real tag dictionary** (see below) |
| 13 | `dev.GetModuleTag("WDT", tags, compiler)` | ✅ Adds `.c=r_cg_wdt.c` `.h=r_cg_wdt.h` `_user.c=r_cg_wdt_user.c` |
| 14 | `wdt.GetTplFile("_c")` | ✅ Returns a `CodeTemplate` (parses out 35 tag nodes) |
| 15 | `compiler.GetTplFile("_c", dev)` | ✅ Returns the outer file framework template |
| 16 | `Project78K0RKind.GetProject(dev,"RL78G13_64pin","R5F100LE",cmp,"probe",outDir)` | ✅ Concrete `Project78K0R` object |
| 17 | `new MVCModelBase()` | ✅ |
| 18 | `model.SetProject(project)` | 🟡 `model.Project` gets set, but along the way `DeviceTC.AccelerateMacro()` throws `NullReferenceException` |
| 19 | `model.GenerateCode()` | ❌ `NullReferenceException` @ `DeviceTC.CheckModuleInput(ModuleControl, bool)` |
| 20 | `CodeFile.GetFile(tags, tpl, "")` | ❌ `ArgumentNullException: key` (the dictionary lookup key is null) |
| 21 | `wdt.GetSubCode(tpl, "")` / `CodeFile.FileCode(tpl, "")` | 🟡 Doesn't throw, but returns an **empty string** |

Step 12's actual output (this is the most convincing one):

```
macroname             = WDT
wdt_use               = WDT_OPERATION_ENABLE
wdt_priority          = Low
wdt_interrupt_use     = (empty)
r_wdt_create          = R_WDT_Create
r_wdt_restart         = R_WDT_Restart
r_wdt_create_userinit = R_WDT_Create_UserInit
r_wdt_interrupt       = r_wdt_interrupt
sublevel              = #n
channel               = (empty)
```

Comparing this against the WDT `_c` template extracted in §3 shows **this is exactly the parameter set the template needs**.
In other words, the chain "settings → tag → template → code" has its first two stages already fully connected.

### 2.4 What's still missing

What's blocking this isn't the API design — it's the **static service layer**. When CS+ opens a project,
`InitializeServiceCommand` first stands up a whole set of singleton services that the standalone host doesn't have:

| Service | Type | What breaks without it |
|---|---|---|
| Resource provider | `Common.CommonResource.CommonResourceManager` + `IResourceProvider` | Already worked around by reflecting the `resource` field directly. The proper way is `LoadResource(new CPResourceProvider())`, but `CPResourceProvider` lives in `CodePart.dll`, which drags in the whole CS+ dependency chain of `Ide.dll` / `BuildToolCCRL` / `PinConfig` |
| Accelerator | `Common.AccelerateManagement.AccelerateManager` | **This is exactly where `SetProject` dies** (`DeviceTC.AccelerateMacro` NullRef) |
| Message box | `Common.MessageBoxManagement.MessageBoxManager` | Not verified. Risk of a modal dialog popping up and hanging |
| Logging | `Common.LonggingManagement.LoggingManager` | Not verified |
| Preferences | `Common.Preferences.PreferencesService` | Not verified |
| Project XML | `AppliletProjectBase.XmlProject` | Tested to be `null`. The real flow would pour the `.mtpj`'s `<SETTING>` into it |

**Assessment**: this is a "still needs a few more layers dug out" problem, not a "dead end."
`MacroSetting.ChangeFromXML(IXPathNavigable)` is public, which means feeding the `.mtpj`'s `<SETTING>` back into a
MacroControl is an officially designed path; `MVCModelBase.GenerateCode()` is a public method. What's left to close
this out is either: initialize the static services in the table above (which likely means gritting your teeth and
loading `CodePart.dll` while providing the minimal environment `Ide.dll` needs), or skip `MVCModelBase` and re-walk
the `PreGenerateCode → per-file GetFile → WriteCode` sequence inside `GetSourceCode()` yourself.

⚠️ **The pre-existing risk on this route still stands** (an earlier investigation already warned about it):
if generation is forced to run while the device environment isn't properly aligned, the engine will use its default
environment (`PrjCompiler` defaults to `CC78K0R`) and produce code that **looks fine but is actually wrong**. This
test also reproduced that exact phenomenon — right after `SelectDeviceByChip`, `dev.PrjCompiler` was momentarily
`CC78K0R`; the `compiler` field had to be manually set to `CCRL`. Any automation must first assert
`DeviceTC.Instance.PrjCompiler == "CCRL"` and `DeviceName == "RL78G13"`.

### 2.5 IronPython vs PowerShell

`ipy.exe` works, but PowerShell was used for this pass, because:
the assembly is marked x86 but loads fine as AnyCPU (tested successfully in a 64-bit process);
the WinForms `UserControl` needs **STA** (`powershell.exe -STA` is the default);
and the template engine can throw a `StackOverflowException` (see §3.4),
so running it in a child process avoids taking down the host. **Logs must be written to disk in real time** —
a StackOverflow kills the process outright, and the stdout buffer would be lost entirely.

---

## III. Where the templates live

**Conclusion: the templates are .NET embedded resources, written in Renesas's own `[!...]` template language — not C# string concatenation.**
Already fully extracted and read.

### 3.1 Three template layers

| Layer | Location | Contents |
|---|---|---|
| File framework | `CodePart\Resources\CommonResources.dll`<br>`…Resources.Template.*.tpl` | `_c.tpl`(3407 B) `_h.tpl`(3810) `head_c.tpl`(5124) `title_c.tpl`(2748) `report_csv.csv` `report_html.htm` |
| Compiler-specific | `CodePart\CommonCompiler\RL78\CodeCCRL.dll`<br>`…Code.Properties.Resources.resources` | `main_c` `systeminit_c` `macrodriver_h` `macrodriver1_h` `userdefine_h` `interrupt_c` `interrupt_h` `pragma_c` `head_s` `start_s` `lk_dr` `mdt_prj` `mdt_prw` `mdt_txt` |
| Peripheral-specific | `CodePart\RL78G13\<X>RL78G13.dll`<br>`…MacroCtrl.Properties.Resources.resources` | `_c` `_h` `_user_c` (CGC additionally has `_pfdl_c` `_pfdl_h`) |

Peripheral template sizes (bytes, `_c` / `_h` / `_user_c`):

| Peripheral | `_c` | `_h` | `_user_c` |
|---|---:|---:|---:|
| WDT | 2 022 | 880 | 938 |
| PCLBUZ | 2 843 | 2 454 | 696 |
| DMAC | 2 950 | 11 961 | 923 |
| KEY | 3 637 | 2 824 | 928 |
| IT | 3 771 | 1 356 | 932 |
| LVD | 1 595 | 1 848 | 917 |
| INTP | 5 026 | 6 773 | 3 328 |
| PORT | 6 031 | 22 890 | 727 |
| IICA | 9 769 | 8 943 | 11 197 |
| ADC | 11 132 | 22 082 | 902 |
| CGC (System) | 11 510 | 8 630 | 866 (+ pfdl 7 476 / 2 229) |
| RTC | 14 076 | 8 551 | 1 773 |
| TAU | 35 889 | 34 270 | 2 191 |
| Serial (SAU) | **47 405** | 19 931 | **32 527** |

### 3.2 Device database

`DevRL78G13.dll` (7.0 MB) has three embedded resources:

| Resource | Size | Contents |
|---|---:|---|
| `MacroForm.Entry.xml` | 32 265 | Part-number → MCUName lookup table. `R5F100LE` → `RL78G13_64pin`. Opens by declaring `LibVersion="V2.05.07.02 [17 Nov 2023]"`, and lists the supported `ProjectKind` (`Project78K0R` …) and `CompilerKind` (`CARL78` / `CCRL` / `GCCRL78` / `ICCRL78`) |
| `MacroForm.RL78G13.xml` | 153 879 | The device database. Root `<RL78G13>`, three child nodes: `<VAR>` (fCLK / fIH / fSUB / fIL / fRTC / fMAIN / VDD … and their `<Effect>` dependency propagation), `<DIR>` (`PIN` / `INT` / `FUNC` / `TAG`), `<MACRO>` (12 peripherals) |
| `MacroForm.Properties.Resources.resources` | 6 818 065 | 376 entries. The vast majority are `io_r5f1xxxx_h` (the `iodefine.h` for each part number, 30–38 KB each), plus `ccrloptionbyte_c` `gccoptionbyte_c` `interrupthandlers_h` |

⚠️ **`RL78G13.xml` has no "legal value range for each setting."** What it has is pin/interrupt/function topology and variable dependencies.
An earlier investigation speculated that "the schema is embedded in `CodeGeneratorEngine.dll`'s resources" —
this pass confirms **it is not there** (`CodeGeneratorEngine.dll`'s resources are only UI designer data, error messages, and two report XSLs).
The valid value range for each setting is actually **encoded in each peripheral DLL's WinForms controls**
(a ComboBox's Items, a set of RadioButtons) — enumerating them means instantiating that UserControl and reading its controls —
and §2.3 step 11 has already proven that this can be done.

### 3.3 The template language

Using WDT `_c` as an example (full original text):

```
[!comment] … [!endc]                      comment block (not output)
[!module PublicModule mergeinclude,mergeglobal] [!endm]
[!module function]
[!module R_WDT_Create titleabstract=initializes the watchdogtimer]
[!template title.c]                       applies title_c.tpl to generate the function header comment
void [!Attribute](void)
{
[!if not macronotuse]
    WDTIMK = 1U;    /* disable INTWDTI interrupt */
    WDTIIF = 0U;    /* clear INTWDTI interrupt flag */
[!if WDT_INTERRUPT_USE]
[!if WDT_PRIORITY High]
    WDTIPR1 = 0U;
    WDTIPR0 = 0U;
[!elif WDT_PRIORITY Level1]
    …
[!endif]
    WDTIMK = 0U;    /* enable INTWDTI interrupt */
[!endif]
[!endif]
[!if R_WDT_Create_UserInit]
    [!R_WDT_Create_UserInit]();
[!endif]
}
[!endm]
```

Instruction set (summarized from the WDT / PORT / global templates):

| Instruction | Meaning |
|---|---|
| `[!TAGNAME]` | Substitute the tag value |
| `[!if TAG]` `[!if TAG VALUE]` `[!if not TAG]` `[!elif]` `[!else]` `[!endif]` | Conditional |
| `[!if condition A or B and C]`, `[!if condition compiler=CCRL]`, `[!if condition channel = 4]` | Expression conditional |
| `[!module NAME attr=val]` … `[!endm]` | Named block (`function` / `subcode` / `macro` / `define` / `pragma` / `portpage` …) |
| `[!module NAME channel]` | Repeats for every channel, substituting `#n` with the channel number |
| `[!subcode NAME]` | Inserts a subcode block from the same file |
| `[!template title.c]` | Applies a global template |
| `[!regor A,B,C,…]` | Joins the non-empty tag values with ` \| ` |
| `[!file SECTION]` / `[!usercode SECTION]` | Inserts a file fragment / user-code region |
| `[!Attribute]` | The name of the current module (the function name) |
| `stylerule = linelength120` | Applies the `LineLengthRule` automatic line wrap |

`[!usercode …]` is the marker set discussed in CLAUDE.md §1.2. The marker text itself comes from
`CodeCompiler.mergedef`, and the actual value tested is:

```
/* Start user code#for. Do not edit comment generated here */
/* End user code. Do not edit comment generated here */
```

(The `#` in `#for` is a field separator; once expanded it reads `Start user code for <section>.`)

### 3.4 The template engine cannot be used as a pure function (tested)

`CodeTemplate` looks like it could stand alone as a template engine (public constructor + `Read` + `GetCode`),
but **testing shows it blows up**:

```
new CodeTemplate()            → OK
tpl.Read(wdt_c_template_text) → OK, parses out 35 tag nodes
tpl.GetCode(myStringDict)     → StackOverflowException, process dies immediately
tpl.GetCode()                 → StackOverflowException
```

The cause wasn't investigated further (a StackOverflow can't be caught). A reasonable guess is that `GetCode`
needs surrounding state such as `FileTag` / `GlobalTag` / `PrjTag` / `SubTemplate`, and recurses infinitely inside
module resolution when they're missing.

Going through the more official `CodeFile.GetFile(ltag, subtpl, old)` instead gives
`ArgumentNullException: key` (even after first calling `CodeCompiler.Load()` to populate
`CodeFile.StdTemplate`'s 8 templates);
`wdt.GetSubCode(tpl, "")` and `CodeFile.FileCode(tpl, "")` don't throw but return an empty string.

~~**Conclusion: the templates can be extracted and read as-is, but the engine cannot be driven standalone by bypassing `MVCModelBase`.**~~

> ⚠️ **That rests on a `StackOverflowException` whose cause this same section says
> was not investigated** — *"the cause wasn't investigated further … a reasonable
> guess is that `GetCode` needs surrounding state"* (flagged 2026-08-17).
>
> **A crash from missing state is evidence the state was missing, not that the
> state cannot be supplied.** That is the same step that was wrong about the
> Code Generator as a whole: "the obvious way in does not work" read as "there is
> no way in", when the missing piece turned out to be one `LoadDevices()` call.
> Nothing needs this route now — but it was not shown to be impossible.

---

## IV. Can the output be reproduced independently

### 4.1 How mechanical the mapping is — tested with PORT

The function body from `fixtures/sample-project/r_cg_port.c`:

```c
void R_PORT_Create(void)
{
    P6 = _04_Pn2_OUTPUT_1 | _00_Pn3_OUTPUT_0;
    PU4 = _01_PUn0_PULLUP_ON;
    PM6 = _01_PMn0_NOT_USE | _02_PMn1_NOT_USE | _00_PMn2_MODE_OUTPUT | _00_PMn3_MODE_OUTPUT | _F0_PM6_DEFAULT;
}
```

The corresponding template:

```
void [!Attribute](void)
{
[!subcode P_SETTING]
[!subcode PU_SETTING]
…
[!subcode PM_SETTING]
}

[!module P_SETTING channel]
[!if condition REG_Pn0_OUTPUT or … or REG_Pn7_OUTPUT]
    P#n1 = [!regor REG_Pn0_OUTPUT,…,REG_Pn7_OUTPUT];
[!endif]
[!endm]
```

One-to-one, no hidden logic. **The file frame** (the DISCLAIMER block, the
`File Name / Version / Device(s) / Tool-Chain / Description / Creation Date` header, the three sections
`Includes` / `Pragma directive` / `Global variables and functions`, and all of the user-code markers) is also entirely
determined by `_c.tpl` + `head_c.tpl` + `title_c.tpl` — not a single line of it is assembled by C#.

### 4.2 But the hard part isn't the templates

The value behind `[!regor REG_Pn2_OUTPUT,…]`, i.e. `REG_Pn2_OUTPUT = "_04_Pn2_OUTPUT_1"`, is
**computed by hand-written C#** in `PortRL78G13.dll`'s `GetExtendTag(StringDictionary)`.
WDT is even more obvious — `Wdt` has `CalculateOptionByte()` / `SetByOptionByte(VariableManager)`,
and its `_c` template contains:

```
[!if WDT_RESTRICTIONS]
    /* Wait 80us */
    for (w_count = 0U; w_count < _[!WAIT_80_MICROSECOND]_WDT_80_MICRO_SEC_CYCLE; w_count++)
```

`WAIT_80_MICROSECOND` is a loop-count value (a hex literal) computed from fCLK.
This kind of "compute a delay from the clock," "compute a constraint from VDD," "compute a divider ratio from fCLK"
logic is scattered across the C# of every peripheral DLL, and interacts through `RL78G13.xml`'s `<Effect>`
dependency web (changing fCLK ripples into ADC / SAU / IICA / TAU).

### 4.3 Another trap: version mismatch

The header of the generated files in `fixtures/sample-project` reads

```
* Version      : CodeGenerator for RL78/G13 V2.03.01.03 [30 Jan 2015]
```

but the device library installed on this machine is **V2.05.07.02 [17 Nov 2023]** (`Entry.xml`'s `LibVersion`).
**So the fixture cannot be used as the "correct output" baseline** — even regenerating with the CS+ GUI would produce
output that differs from the fixture. Any "self-generated vs. officially-generated" comparison must first produce a
fresh baseline using the same installed copy of CS+.

### 4.4 Verdict

**Full rewrite not recommended. Confidence: high.**

The reason isn't that it can't be done, it's that the **failure mode is too bad**: code with wrong register writes
will compile fine, link fine, flash fine, and then show up as timing errors, garbled communication, or spurious
watchdog triggers on the actual silicon — with no automated means of ever catching it. This is the same point
an earlier investigation already warned about: "that's not a failure, it's generating code that
looks fine but is actually wrong."

If it must be done anyway, here's the risk stratification:

| Risk | Peripherals | Reason |
|---|---|---|
| 🟢 Low | **WDT** `PORT` `KEY` `LVD` `PCLBUZ` `IT` | Small templates (< 4 KB), near-1:1 register mapping, no clock arithmetic. WDT's only arithmetic is the 80 µs wait-loop count |
| 🟡 Medium | `INTP` `DMAC` `RTC` | Interrupt priority / vector table interactions, but still table lookups |
| 🔴 High | **CGC(System)** **Serial(SAU/IICA)** `TAU` `ADC` | CGC is the source of every clock (changing it ripples into five peripherals); SAU has to compute baud-rate dividers and SDR values; TAU has to compute prescaler + period; ADC has to compute conversion time and VDD constraints. These peripherals' `_c` templates run 9–47 KB, and `_user_c` also runs to 32 KB (SAU), implying the callback/state-machine logic is complex too |

**Two better options** (in priority order):

1. **Finish off the route in §2.** The templates, device database, peripheral controls, and tag generators are all
   ready-made, correct implementations — all that's missing is static-service initialization. Pulling it off means
   zero rewriting, zero semantic risk.
2. **Only rewrite the "low risk" layer, and reuse the official templates as-is.**
   The template files have already been extracted (`_c` / `_h` / `_user_c`) —
   if you write your own `[!...]` interpreter (the instruction set isn't large, already fully listed in §3.3),
   all that's left to rewrite is the `GetExtendTag` piece — roughly 20 lines for WDT.
   **But mind the license**: the template body's header reads
   `RENESAS ELECTRONICS CONFIDENTIAL AND PROPRIETARY … No part of this program may be
   reproduced or disclosed to others`. Extracting it to study is one thing;
   copying the template text into this project's own source repository is another — **do not do that**.

---

## V. Verified vs. inferred

**Verified by testing**

- The complete list and classification of all 56 exes in the install tree; no Applilet/AP4/Smart Configurator executable
- `CodePart` (gen-1) and `CodePart2` are two independent engines; RL78/G13 goes through `CodePart`
  (basis: `WdtRL78G13.dll` → `CodeCommonLibrary 3.0.0.0`; `CodeGeneratorEngine.dll` does not reference it)
- The public types, method signatures, and fields of every peripheral DLL (via reflection)
- `Wdt` is a WinForms `UserControl`, with no generate method of any kind
- The actual location, name, size, and content of all three template layers (extracted and read)
- The template language's instruction set
- The `Entry.xml` / `RL78G13.xml` / 376 resources embedded in `DevRL78G13.dll`
- The actual result of every step 1–21 in the §2.3 table (including successes and exception stacks)
- `CodeTemplate.GetCode()` throws `StackOverflowException` in a standalone host
- The fixture's generator version (V2.03.01.03) does not match the installed device library version (V2.05.07.02)

**Inferred, not verified**

- "Initializing `AccelerateManager` / `MessageBoxManager` / `LoggingManager` / `PreferencesService`
  would let `GenerateCode()` run to completion" — inferred from the exception stack, never actually done
- Whether an uninitialized `MessageBoxManager` would pop a modal dialog and hang mid-generation — never reached that step
- Whether the `CodePart2` / `CodeGeneratorEngine` route is easier for RX/RZ — not investigated
- The `GetExtendTag` complexity of the other 13 peripherals is estimated from template size and method names, not individually decompiled
- The risk stratification in §4.4 is engineering judgment, not measurement

---

## VI. Next steps (if continuing)

1. ~~**Highest value**: finish initializing `AccelerateManager`, rerun §2.3 steps 18–19.
   `AccelerateManager` is a `public static` class — start by reflecting out its static methods and fields.~~

   > 🔴 **Do not start here** (2026-08-17). This was the top next step on the
   > strength of an exception stack, and §V of this document already flagged it as
   > inferred and never verified. **The route that shipped reaches `Generate()`
   > with `AccelerateManager` never initialised** — `src/scripts/codegen-script.ts`
   > says so outright, and `startCore()` (which is what would initialise it) is
   > deliberately not run. So "initialise it and step 19 passes" is not what the
   > evidence says any more. The blocker diagnosed from those two
   > `NullReferenceException`s was not the blocker.
2. If step 1 gets through, pour the `.mtpj`'s `<SETTING>` back in via
   `MacroSetting.ChangeFromXML` → `MacroControl.SetSetting`,
   then have `GenerateCode()` write to a scratch directory, and **compare it byte-for-byte against what the CS+ GUI generates**.
   Only a passing comparison counts — this step is the acceptance criterion for the whole route.
3. If step 1 doesn't get through, switch to "skip `MVCModelBase`, re-walk
   `PreGenerateCode → per-file GetFile → WriteCode` yourself." `WriteCode`'s signature is already known (§2.2).
4. Whichever route is taken, automation must assert
   `DeviceTC.Instance.DeviceName == "RL78G13"` and `PrjCompiler == "CCRL"` beforehand,
   otherwise it will produce wrong code computed under the `CC78K0R` default environment.

Experiment scripts are in this session's scratch directory (`scratchpad\try-device*.ps1`, `try-gen*.ps1`,
`try-full2.ps1`, `dumpres.ps1`, `reflect.ps1`), and will disappear when the session ends;
the step table in §2.3 is enough to rebuild them.
