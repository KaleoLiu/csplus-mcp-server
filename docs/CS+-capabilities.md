# CS+ for CC — Complete Capability Picture

> This document is the factual foundation for the MCP design. Every item marked ✅ has been verified locally; items marked 📖 come from the official CHM documentation.
> Environment: CS+ for CC **9.16.00.09**, Windows 11, `C:\Program Files (x86)\Renesas Electronics\CS+\CC`
> Created: 2026-08-04

> 🔴 **Read the badges narrowly (audited 2026-08-17).** This is the oldest file in
> the repository and the one that calls itself the authority, which is the worst
> combination: almost everything below was written on 2026-08-04, before there was
> any hardware experience, and later measurements corrected it **elsewhere** without
> coming back here. Fifteen such places are marked inline below.
>
> Two badge meanings to keep separate, because the header conflates them:
>
> * **✅ means "this channel opened on this machine"** — not "this does what you
>   need". Route B's ✅ is a `print` reaching stdout; the four protocol pitfalls,
>   the missing request id and the wedging behaviour were all still ahead.
> * **📖 means "the CHM says so"** — and the CHM describes CS+ across every device
>   family and every emulator. Three of §6.2's headline items cannot run on the
>   only emulator this project has, and one does not exist for RL78 at all. A 📖
>   list is not a capability list until someone checks the device tag.

---

## 1. Product Composition

### 1.1 Executables

| File | Purpose |
|---|---|
| `CubeSuite+.exe` | **Console version.** Shows no main window, output goes to stdout, exits on its own when done |
| `CubeSuiteW+.exe` | GUI version, equivalent to launching from the Start menu |
| `64CS.exe` / `64CSW.exe` | 64-bit launchers |
| `SendBreak.exe` | Sends a break signal |

### 1.2 Installed Compilers

| Toolchain | Version | Path |
|---|---|---|
| **CC-RL** (RL78) | V1.16.00 | `CC-RL\V1.16.00\bin\` |
| CC-RX | V3.08.00 | `CC-RX\V3.08.00\` |
| CC-RH | V2.08.00 | `CC-RH\V2.08.00\` |

CC-RL toolset: `ccrl.exe` (compile/assemble front end), `asrl.exe`, `rlink.exe` (linker), `lbgrl.exe` (library generator),
`rcclang.exe`, `rcadjuster.exe`, `rcmerger.exe`, `udcollector.exe`

> ⚠️ **CC-RL is currently on a 60-day trial.** After it expires, `-Odefault` is implicitly downgraded to `-Olite`, and functional limits apply.
> ~~Every build fixedly emits two licensing warnings, `W0511186` and `W0561018`.~~
> ⚠️ **Not "fixedly two" — they come from two different stages** (corrected 2026-08-17).
> `W0511186` is emitted by the compiler and `W0561018` by the linker, which is visible
> in the verbatim capture at [build-diagnostics-limits.md:75-95](build-diagnostics-limits.md):
> the first appears before `>cstart.asm stkinit.asm`, the second after the `.abs`/`.mot`
> line. **A build that dies at compile time never reaches the linker and emits only
> one.** §5.2 of this very document prints such a build — `Build ended(Error:1,
> Warning:1)` — and [build-diagnostics-limits.md:150](build-diagnostics-limits.md)
> records another at `Error:6, Warning:1`.
>
> `src/core/build-output-parser.ts` is unaffected: it filters by code, not by count.
> What would break is any test or guard asserting *exactly two* suppressed notices
> per build — it fails on every compile-error build, and the mismatch looks like a
> filter bug rather than a wrong premise. Pitfall #4 in §9 repeats the same wording.

### 1.3 Plugins (`Plugins\`)

| Plugin folder | Function |
|---|---|
| `PythonConsole` | **Python scripting engine + external communication server** (the automation core) |
| `IronPython` | IronPython 2.x runtime |
| `CodePart2` | **Code Generator engine for RL78 / RX** |
| `CodeGeneratorRH850` | RH850-specific Code Generator |
| `PinConfig` | Pin configuration |
| `ProgramAnalyzer` | Program analysis (function/variable/call graph) |
| `Stk` | Call Walker (stack usage analysis) |
| `SEditor` | Smart editor |
| `DebugConsole` | Debug console |
| `InCarTools_2` | Automotive tools (**known to cause build errors; officially recommended to use `/np InCarTools`**) |
| `Update` | Update manager |

> Plugin name = folder name. If the folder is `name_nnn` (nnn being a number), specify it **without the `_nnn`** (example: `InCarTools_2` → `InCarTools`) 📖

### 1.4 Device Support

`CC\Device\{RL78,RX,RH850}\Devicefile\*.DVF` — **790 device files for RL78 in total** ✅
Passed at compile time in the form `-dev=<path>\DR5F100LE.DVF`.

> ⚠️ **This is a file count, not the list of parts you can create a project for**
> (clarified 2026-08-17). The count is right; the heading is what misleads. Under
> "Device Support" it reads as "these are the parts CS+ handles", and the two sets
> do not contain one another — which is why `csplus_list_devices` exists: it asks
> CS+ for the names it will actually accept.
>
> The cost of reading it the other way is measured. RL78/G16 looked unsupported
> because no `.DVF` matched the obvious name; the name CS+ offers is
> `R5F1211AxSP`. **`csplus_create_project` fails on a name CS+ does not have**, so
> enumerating `.DVF` to decide what is buildable produces a wrong answer with no
> error attached to it. See [rl78-devices.md](rl78-devices.md).

### 1.5 Peripheral Tools

| Tool | Path |
|---|---|
| **Renesas Flash Programmer** | `Programming Tools\Renesas Flash Programmer V3.23\rfp-cli.exe` (CLI V1.16) |
| License Manager | `LicenseManager\` |
| Emulator Utilities | `EmulatorUtilities\` |
| Call Walker | `Plugins\Stk\CallWalker\` |
| IO Header Generator | `Utilities\IOHeaderGenerator\` |

### 1.6 Documentation (CHM)

`CC\Help\*.chm`, 33 files in total. Extraction method:

```powershell
# Note: must use Start-Process, and must NOT add -NoNewWindow (hh.exe needs its own window station)
Start-Process hh.exe -ArgumentList "-decompile","<output folder>","<file.chm>" -PassThru -Wait
```

Main contents (article counts):

| CHM | Articles | Contents |
|---|---|---|
| `DebugTool-RL78` | 1334 | Complete RL78 debugging reference |
| `po-ProjectOperation` | 751 | **Project operations + command-line spec** |
| `CodeGenerator-API-RL78` | 709 | RL78 code generation API |
| `AnalysisTool` | 440 | Program analysis tool |
| `PythonConsole` | 331 | **Complete Python API reference** |
| `CodeGenerator` | 101 | Code Generator operation |
| `Editor` / `PinConfig` / `PinView` | 198/97/55 | Editor, pin configuration |
| `Message` | 14 | **Error/warning code explanations** |
| `Tutorial-RL78CC` | 248 | RL78 tutorial |

---

## 2. Three Automation Interfaces

CS+ offers three official routes. **All verified.**

### 2.1 Route A: Command-Line Build ✅📖

```
CubeSuite+.exe [action options] [plugin options] <project file.mtpj>
```

| Option | Semantics (official definition) | Measured |
|---|---|---|
| `/bb [build-mode]` | Build (incremental) | ✅ 4–8 s |
| `/br [build-mode]` | Rebuild | ✅ |
| `/bcb [build-mode]` | **Clean, then build** (not "batch build"!) | ✅ |
| `/bc [build-mode]` | clean | ✅ |
| `/bol` | Output the build options list | ✅ |
| `/odp [of=folder][build-mode]` | Output the dependency info file `<project>.deps` | ✅ works — produces **more** output than the manual describes |
| `/cve` | Convert a CA78K0/CA78K0R project to CC-RL, and output `.rcpe` | ⬜ |
| `/np pluginname[,pluginname…]` | Do not load the specified plugin(s) | ✅ |
| `/npall` / `/lp` / `/lpall` | Load none / load specified / load all | ⬜ |
| `/lang ja-JP\|en-US` | Display language | 🔴 **✅ measured, and it is the most consequential option in this table** — see below |

> 🔴 **`/lang` is not cosmetic — omit it and a successful build is reported as a
> failure** (measured; this row said "not measured" until 2026-08-17). Under
> `/lang ja-JP` the build **succeeds** and the parser returns `success: false`,
> because the parser matches English markers (`Build ended(Error:N, Warning:M)`).
> `cs-cli.ts:117` therefore appends `/lang en-US` unconditionally, and CLAUDE.md
> §1.1b makes it a hard rule.
>
> The damage is not recoverable downstream either: CS+ encodes output in the
> console code page, so on a cp950 machine the Japanese katakana is replaced by
> `?` **at the source**. Leaving `/lang` off a new invocation path is a one-line
> change that silently inverts every build verdict on a machine you do not own.

**build-mode semantics** 📖: if omitted, `DefaultBuild` is used; if the specified build mode does not exist in the project, one is **automatically copied based on DefaultBuild**.

`CubeSuiteW+.exe` additionally has `/noproj` (do not load a project) and `/nrs` (ignore rapid start, open a separate process).

Pressing `Ctrl+C` while running forcibly terminates CS+ 📖.

### 2.2 Route B: One-Shot `/ps` Scripts ✅📖  ★Core Finding

```
CubeSuite+.exe /ps <script.py> <project file.mtpj>
```

**Python Console plugin option**: runs the script after the project loads. This is a **fully headless, full-featured automation entry point**.

Official example 📖:

```python
debugger.Connect()
debugger.Download.LoadModule(r"C:\project\test\DefaultBuild\test.out")
debugger.Register.GetValue("pc")
breakpoint = BreakCondition()
breakpoint.Address = "func"
debugger.Breakpoint.Set(breakpoint)
debugger.Go(GoOption.WaitBreak)
debugger.Register.GetValue("pc")
```

Verified ✅: the script's `print` output appears in stdout (after `>>>`), it can write files, and it can access the full API.
The language is **IronPython 2.x** (old-style `except Exception, e:` syntax, `print` as a statement).

**Process lifetime**: `CubeSuite+.exe` exits immediately once the script finishes. To stay resident, the script must block on its own.

> ⚠️ **`/ps` only works on the console version `CubeSuite+.exe`** ~~✅~~
> The official manual lists `/ps` under `CubeSuiteW+.exe`'s plugin options, but testing shows the GUI version **does not execute the script**
> (minimal test: a script that only writes a file — after 90 seconds the file did not exist).
>
> 🔴 **Downgraded from ✅ to "one negative run, undiagnosed" (2026-08-17).** This is
> a single failure, with no diagnosis, standing against explicit official
> documentation that says the opposite — and this project's own notes name an
> untested confound (`/nrs`; without it a second launch may hand off to the
> resident instance and never run anything) and never went back to it. That is the
> exact shape §2.2.1 below is preserved as a warning about: *"what was wrong was
> concluding from 'none of these work' that 'so it can only be done via the GUI'."*
>
> It is left in place because nothing depends on it any more — the console build
> does everything the project needs. But if it is wrong, the GUI process has
> `CodePart2Plugin.Instance` alive with a correct device environment, which
> [dead-ends/codegen-trigger-gui-route.md](dead-ends/codegen-trigger-gui-route.md)
> calls the cleanest solution for code generation. **Re-test with `/nrs` before
> quoting this row.**

### 2.2.1 Code Generator Cannot Be Driven From a Script — ❌ **Overturned (late night, 2026-08-04)**

> **This section's conclusion was wrong; it is kept because its diagnostics are still useful.**
> The entry point was there all along — it's just that in console mode, the first line of `CodePartManager.Load()` is `if (CuiMode) return;`,
> which meant `DeviceTC.LoadDevices()` never ran and the entire initialization chain was broken. Once that step is added back, `/ps` scripts
> can generate code fully. For the approach and the **necessary safety gate**, see [`codegen-trigger-conclusion.md`](codegen-trigger-conclusion.md),
> now wrapped as `csplus_generate_code`.
>
> The list below of "approaches tried and failed" still holds — they genuinely don't work;
> what was wrong was concluding from "none of these work" that "so it can only be done via the GUI."

The conclusion from testing at the time — it looked like a dead end:

| | `/ps` script | `CodePart2Plugin.Instance` |
|---|---|---|
| `CubeSuite+.exe` (console) | ✅ runs | ❌ `None` (plugin not instantiated) |
| `CubeSuiteW+.exe` (GUI) | ❌ does not run | ✅ instantiated |

Approaches tried and failed:

- Enumerating IronPython globals — no `CodeGenerator` / `cg` / `CodePart` entry point of any kind
- `/lp CodePart2`, `/lpall` explicitly loading the plugin — `Instance` was still `None`
- `Activator.CreateInstance` — "this object does not define a parameterless constructor"

The assemblies themselves **are** loaded (`CodeGeneratorEngine`, `CodePart2`, `CodeCommonLibrary` are all in
the `AppDomain`, `CodeGeneratorEngine` has 120+ public types), and lower-level APIs such as
`CodeCompiler.PreGenerateCode(DeviceTC)` / `PostGenerateCode` / `RefreshProject` also exist,
but driving them requires constructing `DeviceTC` and the entire engine state yourself — deep reverse-engineering territory.

~~**The only route that can currently truly automate this is UI Automation** (driving the GUI programmatically).~~
**Overturned**: once `/ps` scripts add back `DeviceTC.LoadDevices()`, generation works, no GUI needed.
See [`codegen-trigger-conclusion.md`](codegen-trigger-conclusion.md).

### 2.3 Route C: Resident Socket Server ✅📖

```python
server.Start()   # call this within the CS+ Python environment
server.Stop()
```

After calling this, CS+ opens a command channel on **TCP 127.0.0.1:61246**. Verified ✅:

```
→ GetStatus\n
← Ready for input\n
```

The official usage 📖 is intended for **external Python 3**:

```python
import sys
sys.path.append(r"C:\Program Files (x86)\Renesas Electronics\CS+\CC\Plugins\PythonConsole\integration_service")
import csplus
csplus.connect()
session_id = csplus.launch_debug_session("")
```

Reference implementation source (not compiled, directly readable):
`Plugins\PythonConsole\integration_service\{csplus.py, isserver\*.py}`

> ⚠️ **That path is where the component belongs — not proof that it is installed.**
> Measured 2026-09-22 on the development machine (CS+ V9.08.00.00): the folder is
> absent and `server` is not defined in the Python environment, while `debugger`
> is. Everything on this page below the `server.Start()` line is therefore
> unreachable on such an install, and the whole debug tool category times out.
> The CHM shipped *with* that same install documents the facility, so it is an
> optional component rather than a version gap. Details, the probe script and the
> probe for it with `tools/probe/integration-service.py`.

**Protocol spec** ✅ (reverse-engineered + cross-verified against the official source)

| Item | Value |
|---|---|
| Command channel | TCP `127.0.0.1:61246` (CS+ is the server) |
| Event channel | TCP `61244` (**external program listens**, CS+ connects back in; optional) |
| Encoding | UTF-8, terminated by `\n`, ~~request/response is one-to-one~~ **matched purely by send order — there is no request id** 🔴 |
| Failure determination | response contains `Failed` |
| Numeric format | hexadecimal, no `0x` prefix |
| List response | `"item1""item2"` |
| Dictionary response | `"k1":"v1""k2":"v2"` |
| Escaping | `&quot; &#13; &#10; &amp;` |
| Event format | `event;debugger state;0;{suspended\|resuming\|reset\|downloaded}` |

> 🔴 **"One-to-one" was the assumption, and it cost a real defect** (corrected
> 2026-08-17). The property that decides whether a client can stay in sync is not
> whether replies pair with requests in the happy case — it is whether a reply
> **carries anything identifying which request it answers**. It does not.
>
> So the pairing is positional, and a timeout breaks it permanently: the timed-out
> command's reply arrives late, gets handed to the next command, and from then on
> every memory value, every register and every expression comes back **shifted by
> one** — plausible numbers, wrong meanings, no error anywhere. A failure is
> therefore one request and two-or-more replies, which is not one-to-one.
> `is-client.ts` now drops the connection rather than risk carrying
> on desynchronised.
>
> This is also why `run` with `waitForBreak` is forbidden (CLAUDE.md §0): a
> timeout there is connection-fatal, and on an E2 Lite that means a physical
> replug. The row above is the sentence that made it look safe.

**27 socket commands**:
`GetStatus` `Disconnect` `Terminatecsplus` `LaunchDebugSession` `TerminateDebugSession`
`IsDebugSessionRunning` `DownloadLoadmodule` `ResumeDebugSession` `SuspendDebugSession`
`ResetDebugSession` `StepIn` `ReadMemory` `WriteMemory` `GetRegister` `SymbolToAddress`
`GetAllBreakpoints` `AddAddressBreakpoint` `RemoveAllBreakpoints` `SkipAllBreakpoints`
`GetVariableSize` `GetVariableType` `GetExpressionInfo` `GetExpressionI` `GetExpressionF`
`SetExpressionI` `SetExpressionF` `GetSourceLineAddress`
+ timer-related: `GetTimers` `GetTimerProviders` `SelectTimerProvider` `IsTimerSupported` `GetTimeMeasurementResult`

> ✅ **Enumerated against the shipped source, 2026-08-17 — the list is complete and
> the total is 32.** Extracting every command-shaped literal from
> `Plugins\PythonConsole\integration_service\{csplus.py, isserver\*.py}` yields 33
> names, of which one (`Failed`) is the failure token from the row above, leaving
> **32 commands: exactly the 27 listed plus the 5 timer ones.** Nothing is missing
> and nothing is invented.
>
> Quote the number carefully, because "27" is what got copied into three other
> places as a design premise ("get Phase 6 working with the official 27 commands
> first") and it is the count *before* the timer group. The socket's real coverage
> is 32 — which is what makes `csplus_timer_measure` reachable over the socket
> rather than needing a `/ps` round trip.

> **Note**: the socket command set is **far smaller than** the Python API (it only covers the debugging core).
> Build settings, project operations, trace, coverage, etc. can only be done via Route B.

### 2.4 Route Comparison

| | A. CLI | B. `/ps` script | C. Socket |
|---|---|---|---|
| headless | ✅ | ✅ | ✅ (requires a resident process) |
| Startup cost | 4–8 s each time | 4–8 s each time | once, then millisecond-level |
| Feature scope | 4 build actions | every API **name** is callable — which is not the same as every API working, see below | 32 debug-core commands (27 + 5 timer) |
| Stateful | ❌ | ❌ | ✅ (debug session persists) |
| Officially documented | ✅ | ✅ | ✅ |

> ⚠️ **"The entire API" conflated two different things** (corrected 2026-08-17):
> every name is *callable* headlessly, and that is what was measured. Whether it
> *returns anything* is a separate question, and two whole subsystems fail it —
> both silently, with a clean call and empty data:
>
> | Subsystem | Headless behaviour |
> |---|---|
> | Code Generator | Returned nothing until `DeviceTC.LoadDevices()` was supplied by hand — `CodePartManager.Load()` opens with `if (CuiMode) return;`. Now solved (`csplus_generate_code`), but the API never documented the missing step |
> | Program Analyzer | `project.GetFunctionList` / `GetVariableList` return **0 entries, always**. No analysis tool is registered against the project in console mode, and there is no equivalent of the above to supply. Still unsolved — see §8 |
>
> The failure mode is what makes the cell worth correcting: a call that returns
> cleanly with nothing in it reads as *your* bug, not as a headless blind spot.
> The repo wrote and deleted a symbol tool on exactly that misreading;
> `csplus_call_graph` exists because the data was found in the linker's
> cross-reference instead. [dynamic-analysis-feasibility.md §5](dynamic-analysis-feasibility.md).

**Recommended combination**: use B to start a resident process and call `server.Start()` + block inside the script → thereafter debugging goes through C, everything else through one-shot B.

---

## 3. Complete Python API Map 📖

Four namespaces: `common` / `project` / `build` / `debugger`, plus basic functions and classes.
(Source: `PythonConsole.chm`, 331 articles in total; the following is the complete listing)

### 3.1 Basic Functions
`ClearConsole` `CubeSuiteExit` `Help` `Hook` `Save` `Source`

### 3.2 `common`
Functions: `common.GetOutputPanel` `common.OutputPanel` `common.PythonInitialize` `server.Start` `server.Stop`
Properties: `ExecutePath` `ConsoleClear` `EnableRemotingStartup` `Output` `ThrowExcept` `UseRemoting` `Version` `ViewLine` `ViewOutput`

### 3.3 `project`
Functions: `Change` `Close` `Create` `Open` `File.Add` `File.Exists` `File.Information` `File.Remove`
`GetDeviceNameList` `GetFunctionList` `GetVariableList` `Information`
Properties: `Device` `IsOpen` `Kind` `Name` `Nickname` `Path`

### 3.4 `build`
Functions: `All` `ChangeBuildMode` `Clean` `File` `Stop` `Update`
Events: `BuildCompleted`
Properties (**readable and writable → the official way to modify build settings**):

```
build.Common.{DataEndian, IntermediateFileOutputFolder, MergedErrorMessageFileOutputFolder,
              MergeErrorMessageFile, PrecisionOfDoubleType, UseDPFPU}
build.Compile.{AdditionalOptions, AssemblySourceFileOutputFolder, FloatType, IncludePath,
               ListFileOutputFolder, Macro, OutputAssemblySourceFile, OutputListFile,
               PrecisionOfDoubleType, PreprocessedSourceFileOutputFolder}
build.Assemble.{AssembleListFileOutputFolder, OutputAssembleListFile}
build.Link.{AdditionalOptions, LibraryFile, OutputFolder, RangeOfDebugMonitorArea,
            SectionAlignment, SectionROMtoRAM, SectionStartAddress, SectionSymbolFile,
            SetDebugMonitorArea}
build.Library.{EnableMathH, EnableMathfH}
build.HexOutput.OutputFolder
build.ROMization.OutputObjectFile
build.IsBuilding   build.Version
```

### 3.5 `debugger`

| Group | Members |
|---|---|
| Connection | `Connect` `Disconnect` `IsConnected` `DebugTool.{Change, GetType, SaveState, RestoreState, SerialNumber, SerialNumberList}` |
| Download/upload | `Download.{LoadModule, Hex, Hex64Kb, HexBank, HexIdTag, Binary, Binary64Kb, BinaryBank, Coverage, Information, Property}` `Upload.{Binary, Intel, Motorola, Coverage}` `Erase` |
| Execution control | `Go` `Run` `Step` `Next` `ReturnOut` `Stop` `Reset` `Jump.{File, Address}` `IsRunning` `GetPC` `GetCpuStatus` `GetBreakStatus` `GetIeStatus` `WaitDebuggerBroke` `WaitDebuggerStarted` |
| Breakpoints | `Breakpoint.{Set, Delete, Enable, Disable, Information}` |
| Action events | `ActionEvent.{Set, Delete, Enable, Disable, Get, Information, GetLine}` |
| Memory | `Memory.{Read, ReadRange, Write, WriteRange, Fill, Copy, NoVerify}` |
| Registers | `Register.{GetValue, SetValue}` `Ie.{GetValue, SetValue}` `SaveRegisterBank.Information` |
| Variables/expressions | `Watch.{GetValue, SetValue}` `Address` `Where` `Whereami` |
| Disassembly | `Assemble.{Disassemble, LineAssemble}` |
| Trace | `Trace.{Set, Get, Clear, Delete, Enable, Disable, Information}` `SoftwareTrace.*` `SoftwareTraceLPD.*` `XTrace.{Dump, Clear, Mode, Addup, Complement}` |
| Timing | `Timer.{Set, Get, Clear, Delete, Detail, Enable, Disable, Information}` `XTime` `XRunBreak.{Set, Refer, Delete}` |
| Performance | `Performance.{Set, Get, Delete, Enable, Disable, Information}` |
| Coverage | `XCoverage.{GetCoverage, Clear}` |
| Interrupt simulation | `Interrupt.{OccurEI, OccurFE, RequestEI, RequestFE, RequestFENMI, PseudoInterrupt, SetTimer, DeleteTimer, ReferTimer, Notification, ExceptionCause}` |
| Pseudo errors | `PseudoError.{SetGo, Get, Clear}` `PseudoTimer.{Set, Delete, Information}` |
| Power consumption | `CurrentConsumption.{Enable, Disable, Get, Clear, Information}` |
| Memory mapping | `Map.{Set, Clear, Information}` `GetIORList` |
| Multicore | `IsMulticore` `ProcessorElement` `ProcessorElementName` `GetProcessorElementNames` |
| Options | `Option.{MainClockFrequency, SupplyPower, SupplyPowerVoltage, CpuEndian, ResetMask, OpenBreak, Coverage, Timer, Trace, TraceTarget, TraceBranchPC, TraceDataAccess, TracePriority, AfterTraceMemoryFull, AccumulateTraceTime, UseTraceData, ReuseCoverageData, AccessDuringExecution, AccessStopExecution}` |

### 3.6 Classes (33 total)

`ActionEventCondition` `ActionEventInfo` `ActionInfo` `BankedRegisterInfo` `BreakCondition`
`BreakpointInfo` `BuildCompletedEventArgs` `CurrentConsumptionInfo` `DisassembleInfo`
`DownloadCondition` `DownloadInfo` `FunctionInfo` `IORInfo` `MapInfo` `PerformanceCondition`
`PerformanceEventInfo` `PerformanceInfo` `PseudoErrorCondition` `PseudoErrorInfo`
`PseudoTimerCondition` `PseudoTimerInfo` `SoftwareTraceEventInfo` `SoftwareTraceInfo`
`SoftwareTraceLPDEventInfo` `StackInfo` `TimerCondition` `TimerEventInfo` `TimerInfo`
`TraceCondition` `TraceEventInfo` `TraceInfo` `VariableInfo` `XRunBreakInfo` `XTimeInfo`

---

## 4. Project Model

| Extension | Meaning |
|---|---|
| `.mtpj` | **Main project file** (UTF-8 XML, root node `<CubeSuiteProject>`, composed of `<Class Guid>` / `<Instance Guid>`). Sample project: 400 KB, 27 Class blocks |
| `.mtsp` | Subproject |
| `.mtud` | User debug data (event names, etc.) |
| `.mtpu` | Per-PC, per-user settings (`c1_user.mtpu`) |
| `.rcpe` | **Common project file** (importable by e2 studio). Contents: file list, device, build options. ⚠️ **`project.Save()` rewrites it** — measured 149,860 → 4,699 bytes, and the entire `<CodeGeneratorData>` block is dropped. Only the 2022 sample in the CS+ install directory contains that block |

**build mode**: a project can have multiple sets of build settings, defaulting to `DefaultBuild`. `/bb <mode>` can specify one; if it doesn't exist, DefaultBuild is automatically copied.

`.mtpj` file item structure:
```xml
<Instance Guid="...">
  <Name>r_main.c</Name>
  <Type>File</Type>            <!-- or Category -->
  <RelativePath>r_main.c</RelativePath>
  <ParentItem>...</ParentItem>
</Instance>
```

✅ **A CLI build does not modify `.mtpj`** (SHA is identical before and after the build). Compiler version migration is only applied in memory.

> ⚠️ The in-memory half is corroborated by the tool's own report text; the SHA
> comparison this sentence cites **was never written down**, and the surviving
> corroboration is a size check on a build that was rejected before it ran. Nobody
> has diffed the file across a *successful* migrated build. Low stakes — but if you
> are about to build a workflow that assumes `.mtpj` is byte-stable and skips
> backing it up, that assumption currently rests on an unrecorded measurement.

---

## 5. Build System

### 5.1 Toolchain Invocation (obtained via `/bol`) ✅

```
ccrl.exe <sources> -cpu=S2 -obj_path=DefaultBuild
         "-dev=...\Device\RL78\Devicefile\DR5F100LE.DVF" -g -I . -c -msg_lang=english
rlink.exe -subcommand=DefaultBuild\<project>.clnk
```

Artifacts: `.obj` → `.abs` (ELF) + `.mot` (S-record) + `.map` + `.clnk` (linker subcommand file)
A successful build also produces `QualityReport(<project>,<build mode>).txt` (containing the full command line and the complete subcommand text)

### 5.2 Output Format ✅

```
[Information]Build Tool
------ Start build(<project>, <build mode>) ------
>r_main.c r_systeminit.c ...

[Error]Build Tool
r_main.c(87):E0520029:Expected an expression

[Error]Build Tool
------ Build ended(Error:1, Warning:1)(<project>, <build mode>) ------
========== Ended(Success:0 Projects, Failed:1 Projects)(<time>) ==========
```

Parsing rules:

| Item | Pattern |
|---|---|
| Section header | `[Information\|Warning\|Error]Build Tool` |
| Diagnostic | `^(?<file>[^(]+)\((?<line>\d+)\):(?<code>[EWM]\d+):(?<msg>.*)$` |
| Build summary | `Build ended\(Error:(\d+), Warning:(\d+)\)\((.+?), (.+?)\)` |
| Overall summary | `Ended\(Success:(\d+) Projects, Failed:(\d+) Projects\)` |
| Project loading | `P:[Notice]` + `(NN%)Loading project ...` |
| Must be collapsed | the entire `========== Difference information about project ==========` section |
| Must be filtered | `W0511186`, `W0561018` (licensing noise) |

### 5.3 ⚠️ Exit Code Is Always 0 ✅

| Scenario | ExitCode |
|---|---|
| Build succeeded | `0` |
| **Build failed (Error:1)** | **`0`** |
| **Illegal command-line option** | ~~**`0`**~~ **`0` to a file, `0xC0000005` through a pipe** 🔴 |

**Success/failure can only be determined by parsing stdout + checking that artifact files exist.**

> 🔴 **The one exception, and it is on the production path** (measured later the
> same day, recorded in CLAUDE.md §1.1, never brought back here). When the command
> line itself is rejected — known trigger `/bb <nonexistent build mode>` — CS+
> crashes in a native destructor during shutdown and returns `0xC0000005`. It
> returns `0` when redirected to a file; **only a pipe sees the crash**, and a pipe
> is what `ProcessRunner` uses.
>
> This does not weaken the rule above, it sharpens it: **the complete error message
> is printed to stdout before the crash.** So parse stdout as usual, annotate the
> non-zero exit with `describeAbnormalExit()`, and never discard stdout because of
> it. Two failure modes follow from the stale row: a guard asserting
> `exitCode === 0` for a rejected command line fails intermittently, and — worse —
> someone sees `0xC0000005`, treats it as the verdict, and throws away the output
> that already says exactly what was wrong.
>
> (Measure exit codes with Node's `spawn`. PowerShell 5.1 misreports them for
> native programs, which is how the row came to read `0`.)

### 5.4 Encoding ✅

~~Capturing directly in PowerShell works fine; redirecting to a file with `-RedirectStandardOutput` produces mojibake.~~
On the Node side, decoding must use the console code page (locally **cp950**). The compile messages themselves are ASCII because of `-msg_lang=english`.

> 🔴 **The polarity is the other way round** (corrected 2026-08-17 from a
> measurement of 2026-08-04 that never made it back here). For the same call:
>
> | stdout is | Encoding | `於` |
> |---|---|---|
> | a **pipe** (Node `spawn`) — the production path | **cp950** | `A9 F3` |
> | a **file** (`cmd >`) | UTF-8 | `E6 96 BC` |
>
> So the redirect is the well-formed one and the pipe is the code-page one. The
> sentence above describes the mojibake you get from decoding a cp950 pipe as
> UTF-8 — attributed to the wrong side of the comparison.
>
> Sampling with `cmd >` creates the false impression that CLAUDE.md §1.4's cp950 rule needed
> overturning. **This sentence is that impression, left standing in the file that
> calls itself the authority** — which is the danger: someone samples CS+ output
> through a redirect, sees clean UTF-8, concludes `ProcessRunner`'s cp950 decoding
> is wrong, removes it, and mojibakes every real run.

✅ Building with paths containing spaces, `+`, and CJK characters works fine (tested with a path such as `...\CS+ test project dir\`, where "test project" was originally CJK).

---

## 6. Debug System

### 6.1 Supported Debug Tools 📖 (RL78)

| Tool | Description |
|---|---|
| **Simulator** | Built-in simulator, no hardware required |
| **E1** | Supports hot plug-in |
| **E20** | Supports hot plug-in |
| **EZ Emulator** | |
| **IECUBE** | Full-featured ICE |
| **COM Port** | Serial port connection |
| **E2 / E2 Lite** | 🔴 **absent from this transcription — and it is the only emulator this project has.** The CHM names them elsewhere; see below |

Debugging with **FAA** and **SMS** is also supported 📖.

> 🔴 **The one debug tool actually in use here was missing from the table headed
> "Supported Debug Tools"** (added 2026-08-17). This is an incomplete
> transcription, not a statement that the E2 Lite is unsupported — everything in
> `csplus-debug-hardware` was measured on one. The cost of leaving it out is
> specific: a reader checking whether their E2 Lite is supported consults the
> authority file, does not find it, and either borrows an E1 or writes off
> hardware debugging entirely.
>
> Where the distinction genuinely bites is §6.2, not here — see the next block.

### 6.2 Capability Scope 📖

Download/upload, source-level and disassembly-level debugging, breakpoints and action events, memory/register/IOR access,
watch expressions, **trace**, **timer / execution time measurement**, **performance measurement**, **coverage**,
pseudo-interrupt and pseudo-error injection, **power consumption measurement** (CurrentConsumption), multicore (PE) support.

> 🔴 **A 📖 list spans every device family and every emulator. Three of these
> cannot run here, and one does not exist for RL78 at all** (corrected 2026-08-17;
> [dynamic-analysis-feasibility.md](dynamic-analysis-feasibility.md) reached the
> opposite conclusion and this file was never updated).
>
> | Item | Device / tool tag in the CHM | On an RL78 + E2 Lite |
> |---|---|---|
> | **performance** | `[RH850]` | ❌ **Does not exist for RL78.** The emulator list after the tag means "on RH850, these emulators support it" — not the reverse |
> | **coverage** | `[IECUBE][IECUBE2][Simulator]` | ❌ E1/E2/E2 Lite appear nowhere. Simulator only |
> | **trace** | `[E1][E20][EZ Emulator][COM Port]` + Simulator | ❌ E2 Lite is not on the list — and the chip must also carry an OCD trace unit |
> | timer / execution time | no device tag | ✅ shipped as `csplus_timer_measure` |
>
> `debugger.Timer.Detail` is `[RH850]` too; plain `Timer.Get`/`Set` is what
> shipped. **Read a 📖 capability list as a menu for the whole product, and check
> the device tag before planning a tool off it** — `csplus_trace`,
> `csplus_coverage` and `csplus_performance` were all proposed from this line, and
> none of the three can ever run on the hardware here.

### 6.3 Flashing (Independent of CS+) ✅

`rfp-cli.exe` (Renesas Flash Programmer CLI V1.16):

```
-ld/-list-devices  -lt/-list-tools  -li/-list-interfaces  -ls/-list-speeds
-d/-device <type>  -t/-tool <type>[:<serial>]  -if/-interface  -s/-speed
-vo/-voltage  -wv (RL78 wide voltage)  -run  -reset  -osc <freq>  -auth <type> <code>
-range / -range-exclude / -fill / -file / -bin / -data / -userkey / -fo
```

`-list-tools` can detect connected E1/E2 devices ✅. This route requires no CS+ at all.

> ⚠️ **True of the binary, false of the hardware** (qualified 2026-08-17).
> `rfp-cli.exe` needs no CS+ installed or running — but the emulator is a **single
> exclusive resource**, so a live *or abandoned* CS+ debug session blocks it
> outright. Independence of the software is not independence of the device.
>
> This matters most in the situation where someone reaches for it: recovering from
> a session that has gone wrong. `rfp-cli` then returns `E3000204`, which reads as
> "the flash tooling is broken" and is really "the emulator is still claimed".
> Note also that `csplus_detect_tools` will happily read the serial number in this
> state — **only `csplus_flash_info` distinguishes the two**, and a wedged E2 Lite
> has no software recovery at all (CLAUDE.md §0). Conclusion #4 in §10 calls this
> route "most robust", which is exactly the claim someone leans on here.

---

## 7. Code Generator (RL78)

**Engine**: `Plugins\CodePart2\CodeGeneratorEngine.dll`
Sample project generator version: `CodeGenerator for RL78/G13 V2.03.01.03 [30 Jan 2015]`

**Settings storage**: **only in `.mtpj`**, inside the escaped `<SETTING>` block, **375 setting nodes** in total ✅

> Earlier versions of this document said `.rcpe` also has a mirrored copy — that's only true for the 2022 sample in the CS+ install directory.
> CS+ 9.16's `project.Save()` rewrites `.rcpe` into a stripped-down version without the Code Generator data (measured 149,860 → 4,699 bytes).

`<SETTING>` contains **only peripherals that have already been configured**. Unused peripherals (Serial, A/D, RTC…) don't exist in it at all,
~~so they cannot be enabled by editing the XML — this must be done in the GUI.~~

> **Overturned (2026-08-05, all 12 peripherals passed)**: ~~the first half is still true — editing the XML indeed cannot enable them,
> because the switch isn't in any flag in `.mtpj`, but in each function's own `InUse`.~~ But that doesn't mean the GUI is required:
> `csplus_enable_peripheral` achieves it via the engine's `SetModuleUse` / `SetFuncUsage` sequence.
> See CLAUDE.md §1.2c.
>
> 🔴 **Overturned again (2026-08-17), and the struck sentence contradicts itself.**
> The `InUse` it names as the real switch **is an attribute inside the `.mtpj`** —
> so "the switch isn't in the `.mtpj`" is false on its own terms. The operative
> half is false too, and the counter-example is the peripheral that has neither a
> macro nor a single control:
>
> **DMAC is enabled purely by writing the project file**, which is what the GUI
> itself does — `<DMAC SetFlag>` False→True, each `R_DMAC*_Create InUse` 2→1, and
> a `<DMA0>` block whose one key is `Operation` / `MODULE_USED` /
> `DMA_MODULE_USED` depending on the part. It generates on all eight families that
> carry it. See [rl78-dmac.md](rl78-dmac.md).
>
> The shape is worth more than the correction: a story that fits the *engine*
> route's evidence was stated as a property of the project file, and was never
> tested against the *file* route. It stood for twelve days, during which "the
> engine cannot reach it" was read as "it cannot be done" — with the empty
> `R_DMAC0_Create` sitting there the whole time as the thing to aim at.

```xml
<WDT>
  <setting name="Operation" value="unused" />
  <setting name="Overflow_time" value="7" />
  <setting name="Interval_interrupt_priority" value="3" />
</WDT>
```

**Generated artifacts**: `r_cg_*.c` `r_cg_*.h` `r_systeminit.c` (and `r_main.c`). On regeneration **in Merge mode**, only the following survives:

```c
/* Start user code for <section>. Do not edit comment generated here */
/* End user code. Do not edit comment generated here */
```

> 🔴 **The mode qualifier is not optional, and it was missing** (added 2026-08-17).
> The survival rule is a property of the project's **output mode**, and this file
> stated it unconditionally — then mentioned "change the output mode" at the end of
> the section as a neutral feature, without connecting the two.
>
> | Output mode | What survives inside the markers |
> |---|---|
> | **Merge** (what the sentence describes) | 12/12 planted strings survived; 0/12 outside the markers |
> | **Overwrite** | ☠️ **nothing — not even the marked region.** Measured, not inferred |
> | no output | file not written |
>
> So moving hand-written code inside `Start/End user code` is protection **only if
> you know the mode**, and getting it wrong destroys the code with no error and no
> warning. `csplus_list_user_code_regions` and `csplus_check_generated_code` read
> the mode and change their advice accordingly — **call one of them before touching
> any generated file** (CLAUDE.md §1.2).
>
> When there is a substantial amount of new code, do not push it into generated
> output at all: add your own `.c` and register it with
> `csplus_modify_project_files`. An unregistered `.c` is never compiled.

| Fact | Impact |
|---|---|
| ✅ `/bb` `/br` **do not trigger** code generation | safe for automated builds |
| ~~❌ The command line has **no** entry point for code generation~~ **Overturned** | `csplus_generate_code` triggers it headlessly, see [`codegen-trigger-conclusion.md`](codegen-trigger-conclusion.md) |
| ⚠️ One click of "Generate" in the GUI → edits outside the protected regions **silently vanish** | **the biggest risk when editing generated code** |

Feature-wise 📖: you can configure whether a given file is generated, rename files, rename API function names, change the output mode, change the output folder, change the text encoding, and output a report file.

---

## 8. Analysis Tools (Program Analyzer) 📖 — 🔴 **none of it is reachable headlessly**

> **Every item in this list is GUI-only** (established 2026-08-17). In a document
> whose whole purpose is "what can be automated", a bare feature list with no
> reachability note reads as available, and it is not: **no analysis tool is ever
> registered against the project in console mode.** `project.GetFunctionList` and
> `GetVariableList` are callable, return cleanly, and return **0 entries, always** —
> the data comes from Program Analyzer, which never starts.
>
> The repo has already paid for this once: a symbol tool was written on top of
> Program Analyzer and deleted. `csplus_call_graph` exists because the same
> information was found in the **linker's cross-reference output** instead, and
> `csplus_map_analysis` reads the map file. Those are the two routes that work.
> See [dynamic-analysis-feasibility.md §5](dynamic-analysis-feasibility.md).

- Function information, variable information
- **Function call graph (Call Graph)**
- Class/function/variable information
- Jump to definition/declaration
- Set breakpoints/register watches directly from analysis results
- Reference location list
- Custom columns, sorting, filtering

There is also **Call Walker** (`Plugins\Stk\CallWalker`) for stack usage analysis.

---

## 9. Known Limitations and Pitfalls

| # | Item |
|---|---|
| 1 | **Exit code is always 0** — success/failure can only be determined by parsing the output. *One exception: a rejected command line crashes CS+ with `0xC0000005` through a pipe, after printing the full error to stdout — §5.3* |
| 2 | ~~**No CLI trigger for code generation** — peripheral settings are effectively read-only~~ **Overturned 2026-08-04**, see [`codegen-trigger-conclusion.md`](codegen-trigger-conclusion.md) |
| 3 | **Code Generator overwrites edits outside the protected regions** — and in `Overwrite` mode, *inside* them too. Check the mode first, §7 |
| 4 | CC-RL 60-day trial; ~~2 licensing warnings per build~~ **`W0511186` at compile, `W0561018` at link — a compile-error build emits only the first**, §1.2 |
| 5 | Console output is not UTF-8 (locally cp950) — **through a pipe**, which is the production path; a redirect to a file is UTF-8, §5.4 |
| 6 | CS+ is single-instance oriented; ~~`/nrs` can force a separate process~~ ⚠️ **untested, and it belongs to `CubeSuiteW+.exe`, which the automation never launches.** What this project actually shipped is serialisation — one CS+ at a time, enforced by the caller. Adding `/nrs` to a console build's arguments buys no parallelism and skips the mutex that is genuinely required |
| 7 | The `InCarTools` plugin is known to cause build errors; officially recommended to use `/np InCarTools` |
| 8 | IronPython uses **Python 2 syntax** (the `csplus` module on the socket side is the one that's Python 3) |
| 9 | `CubeSuite+.exe` exits immediately once a `/ps` script finishes — staying resident requires blocking on its own |
| 10 | `debugger.Address` (symbol-to-address) is unavailable before the debug tool connects 📖 |
| 11 | `hh.exe -decompile` fails silently if `-NoNewWindow` is added |

---

## 10. Conclusions for the MCP Design

1. **The backbone is Route B (`/ps` scripts)**, not CLI parsing. The CLI is used only for plain builds.
2. **Resident architecture**: `CubeSuite+.exe /ps daemon.py <project>`, `daemon.py` calls `server.Start()` and then blocks
   → debug operations go through the 61246 socket (millisecond-level, stateful), everything else through one-shot `/ps`.
3. **Build settings are writable** (`build.Compile.IncludePath` / `Macro` / `build.Link.*`), no need to touch the XML.
4. **Flashing uses `rfp-cli.exe`**, independent of CS+ **the software** — but not of the emulator, which is a single exclusive resource. It is not a recovery route for a wedged session; see §6.3.
5. ~~**Code Generator is read-only, not writable**~~ **Overturned**: both reading and writing work (`csplus_set_peripheral_config`
   + `csplus_generate_code`), but user-code-region protection **must** be built in, along with a device safety gate before generation
   (when the engine has no device attached, `Generate()` reports no error — it just produces wrong code). See CLAUDE.md §1.2b.
6. The data source for error code explanations is `Message.chm` (can be pre-extracted into embedded JSON).
