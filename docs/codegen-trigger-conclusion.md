# Code Generator Headless Trigger — Achieved

**Status: succeeded.** Late night on 2026-08-04, under `CubeSuite+.exe /ps` console mode,
all 13 Code Generator files of an RL78/G13 project were fully generated without a single human click.

This document is the conclusion and the operating instructions. The individual investigations for the four routes are here:

- [`codegen-trigger-engine-route.md`](codegen-trigger-engine-route.md) — the one that found the root cause, **the successful route**
- [`dead-ends/codegen-trigger-gui-route.md`](dead-ends/codegen-trigger-gui-route.md) — MSAA / menu / shortcut keys, fallback
- [`dead-ends/codegen-trigger-needrefresh-route.md`](dead-ends/codegen-trigger-needrefresh-route.md) — confirmed dead end
- [`dead-ends/codegen-trigger-direct-route.md`](dead-ends/codegen-trigger-direct-route.md) — standalone host, stuck at the service layer

---

## Root cause: a gap in initialization order

The earlier verdict of "impossible" was wrong, but wrong for a good reason — **the entry point was there all along, it just had never been initialized**.

```
CodePartManager.Load()
    └─ if (SystemManager.CuiMode) return;      ← IL_0000, the first line in console mode returns immediately
                ↓
       DeviceTC.LoadDevices() never runs
                ↓
       DeviceTC.DeviceList is empty
                ↓
       CPProjectManager.GetProjectKinds() attaches devices per DeviceList,
       then removes every kind where DeviceList.Count == 0
                ↓
       ProjectAdapters = 0, and **cached in the singleton**
                ↓
       CodePartManager.GetTool(project) returns null for any project
```

So in console mode, every Code Generator object exists and is alive,
but there is no device, no project, no modules. The previously measured
`DeviceName=None` / `PrjCompiler=CC78K0R` / `ModuleList.Count=0` all trace back to this.

`CC78K0R` is not "the wrong plugin got loaded" — it is simply the default field value of `DeviceTC`.

> An important premise correction: **RL78/G13 uses the first-generation `CodePart`, not `CodePart2`.**
> The earlier attempts aimed at `CodePart2` / `CodeGeneratorEngine.dll` were pointed at the wrong target from the start.
> The two engines are independent: `CodeGeneratorEngine.dll` has no reference at all to `CodeCommonLibrary`.

---

## A working sequence

Seven stages, all drivable from an IronPython 2.7 script:

| # | Action | Key detail |
|---|---|---|
| 1 | Get `ProjectManager.Instance.CurrentProject` | The `/ps` global `project` is only a `PipExecutor` facade — **not** the internal `Projects.Project` |
| 2 | `DeviceTC.LoadDevices()` | Makes up for the step CUI mode skips. `DeviceList` 0 → 10 |
| 3 | Reflection call into `CPProjectManager`'s `GetPrjectAdapters()` (protected, the misspelling is in the original) | Appends to the existing empty list, no duplicates. `ProjectAdapters` 0 → 7, including `CPAdapterCCRL` |
| 4 | `AddFactory(CodePartFactoryHelper())` | `CodePartFactoryHelper.guid` is a `static public` field |
| 5 | `SetToolToProject(prj, guid)` then reflection call into `CodePartTool.Load(Project)` | `SetToolToProject` is a public method of `Ide.dll` |
| 6 | `CodePartTool.Active()` | **Throws, and must be tolerated** — the last line is the pure-GUI `PanelCreatorCodePart.ShowTool`. Every step that builds the engine model happens before it. Afterward `Actived == true`. ⚠️ **But the script does not check *which* throw it caught** — see below |
| 7 | **Safety gate**: verify the device is correct | See below |
| 8 | `tool.Generate()` | |

There is no need to run `CodePartPlugin.startCore()` — it only initializes the logger / message box / accelerator keys,
~~and the `CPMessageBoxShower` it installs is harmful in a `/ps` environment (it pops a dialog and stalls an unattended run).~~

> ⚠️ **"Not needed" is measured. "Harmful" is a guess — `startCore()` was never
> run, so no dialog was ever seen** (separated 2026-08-17). Generation works
> without it; that half stands.
>
> The companion document records the honest version as an open question, and
> pointing the *other* way: with no shower installed, *"need to confirm whether it
> then throws (good) or NREs and hangs (bad)"*. The hypothesis has since been
> copied verbatim into the shipped script's comments, which is how a guess becomes
> a constraint.
>
> It costs something. `MVCModel..ctor` is flagged in
> [codegen-trigger-engine-route.md](codegen-trigger-engine-route.md) §5.9 as
> possibly throwing without the logger — so a maintainer who needs the logger or
> `AccelerateManager` initialised has ruled out `startCore` permanently on a
> hazard nobody measured. And the untested direction is the more interesting one:
> **are generator error messages currently being swallowed for want of a
> message-box shower?**

> ⚠️ **Step 6's "expected" label is not earned by the check that produces it**
> (flagged 2026-08-17). That `ShowTool` is the last statement of `Active()` is
> IL-verified, and "the model is built before it" follows from that. What is **not**
> established is that the throw actually observed *is that one*.
>
> The script catches every exception from `Active()` identically, records only the
> last traceback line into a note labelled `(expected)`, and carries on
> (`codegen-script.ts:349-350`). A failure **earlier** inside `Active()` —
> `initializeViewList()` constructs four Infragistics-backed `UserControl`s, flagged
> as untested in [codegen-trigger-engine-route.md](codegen-trigger-engine-route.md)
> §5.9 — would be recorded with exactly the same reassuring wording.
>
> On a new family or a new CS+ version, that turns a genuine early failure into
> known-benign noise: the safety gate becomes the only thing between it and
> generation, and the notes field **actively misdirects** whoever investigates.
> The fix is small — match the traceback against `ShowTool` before calling it
> expected, and surface anything else as a real note.

### Threading: do not open your own

`STAThreadInvokeUtility.threadCaller` is installed by `CodePartTool`'s **static constructor**
(`new STAThreadCaller(new Control())`), meaning it gets installed on whichever thread first touches that type —
which is the `/ps` script thread. That `Control` has no parent, no handle,
`InvokeRequired` is false, so `Generate()` just executes in place.

**Conversely: never open a separate thread just to "get an STA thread".**
That would make `Control.Invoke` require a message pump the console build doesn't have, and it would deadlock outright.

### The subscriber to `GenerateCode` is not WinForms

A whole-assembly IL scan shows `add_GenerateCode` has exactly one call site: `MVCExtension.MainMenuView..ctor`,
and `MainMenuView : MVCViewBase : System.Object`.
(Only `MacroView` / `FileView` / `FileTreeView` / `MacroToolMenuView` are `UserControl`.)
That is why the event still has a listener in headless mode.

---

## The safety gate (must not be skipped)

Before calling `Generate()` you **must** confirm the engine has the project's actual device attached.

⚠️ **What follows is the original three-check first draft; the shipped version has five — do not implement this version.**
The first draft hardcoded the device name as `"RL78G13"`, so it breaks the moment the chip changes; and it is **missing** the one decisive comparison.
See CLAUDE.md §1.2b and [`src/scripts/codegen-script.ts`](../src/scripts/codegen-script.ts) for the shipped version
(⚠️ **not** `src/core/codegen-script.ts` — that path does not exist and never did; `src/core/` holds
`codegen-guard.ts`, a different file. The wrong path is repeated **inside the shipped source itself**, at
`codegen-script.ts:173` in `crossCheckGate`'s own error message and again in the comment at `:393` — so a
runtime gate-disagreement sends you looking for a file that isn't there, and the nearest match is the wrong
one to edit):

```
projectBound     the engine's ProjectMap actually holds this project object
mcuMatches       AppliletProject.MCUName == the .mtpj's <DeviceName>   ← the decisive one
familyMatches    Device.DeviceName == the CG payload's root tag
modulesLoaded    ModuleList.Count > 0
compilerSelected PrjCompiler is non-empty
```

`mcuMatches` is the key one, and exactly the one the first draft lacked: ~~the chip name is derived along **two completely independent paths**,
and only if they match does it mean the device library was really loaded for this project, rather than having fallen back to a default.~~
The first draft only compared the family string, so a wrong device in the same family would still pass.

> ⚠️ **"Two completely independent paths" is not established, and it may be one
> path compared with itself** (flagged 2026-08-17). Nothing anywhere records where
> `AppliletProject.MCUName` comes from. Both sides of the comparison originate in
> the same `.mtpj`:
>
> * `expected.mcu` is scraped from the build tool's `<DeviceName>` elements.
> * The engine's `AppliletProject` is constructed by
>   `GetProject(kind, dev, compiler, xml, …)` where `xml` **is the CG payload** —
>   which already carries `<ChipName Text="R5F100LE">`.
>
> If `MCUName` echoes that string, the check proves the two halves of the project
> file agree — **not** that a device library loaded. The one place this repo
> documents the vocabulary points the other way: `DeviceTC.GetMCUName("R5F100LE")`
> returns `"RL78G13_64pin"`, and the `.mtpj`'s own `<MCUName>` node reads
> `RL78G13_64pin`, not the part number. `familyMatches` is weaker still — the
> engine loads the device *from* `./VAR/DeviceName`, and the check compares the
> result against the payload's root tag.
>
> **Do not remove either check** — cheap, and they do catch an unbound engine. But
> the check that actually demonstrates a device library loaded is **`modulesLoaded`**
> (`ModuleList.Count > 0`), which this section calls secondary. And the case the
> paragraph promises to catch — *a wrong device within the same family* — is
> exactly the one it may not: if you need that guarantee, **compare the generated
> register addresses**, don't rely on `mcuMatches`.
>
> Settling it is one reflection call: read `AppliletProject.MCUName` on a project
> whose `<ChipName>` and `<DeviceName>` deliberately disagree.

First draft (for comparison only, **do not copy it**):

```
DeviceTC.Instance.DeviceName        must contain "RL78G13"     (not None)
DeviceTC.Instance.PrjCompiler       must be "CCRL"              (not CC78K0R)
DeviceTC.Instance.ModuleList.Count  must be > 0
```

**Reason**: calling `Generate()` on the engine while no device is attached does not raise an error,
~~it just produces code that looks plausible but has the wrong register writes, using the wrong device model.
That code will compile, link, and flash successfully, and then fail on the silicon —
far more dangerous than an outright failure.~~

> ⚠️ **Keep the gate. But the failure mode above has never been observed** — it is
> a prediction, and this is the whole justification for the five checks
> (established 2026-08-17).
>
> No run anywhere in this repository produced wrong-register output, let alone
> compiled, flashed or ran it. **The one time a generate entry point was actually
> invoked on an unpopulated engine, the result was the opposite of the story**:
> the record of that run lists
> `InitializeServiceCommand` / `SatrtWorkBenchCommand` / `ReloadProjectCommand` /
> `GenerateAllFilesCommand` — *"All four ran without exceptions, but **nothing was
> produced**."* Zero files, not wrong files. The wording that seeded this
> paragraph is labelled **"Key risk"** there and "the pre-existing risk on this
> route still stands" in
> [dead-ends/codegen-trigger-direct-route.md](dead-ends/codegen-trigger-direct-route.md) —
> a warning about what *might* happen. What direct-route.md did reproduce is the
> `CC78K0R` **engine state**, not any output.
>
> **Why this still argues for the gate, not against it:** the gate is five cheap
> reads before an operation whose failure mode is *uncharacterised*. Uncharacterised
> is a reason to gate, not a reason to relax.
>
> **Where it matters is the other direction.** Anyone loosening or bypassing the
> gate — say for a family whose `MCUName` does not round-trip — currently has no
> idea what they are risking, because nobody knows whether an unpopulated engine
> emits silently wrong code or simply emits nothing. Those call for very different
> responses. If you ever have a scratch project you can afford to lose: skip the
> gate deliberately, generate, and **diff the output against a GUI-made project**.
> That is the measurement this paragraph has been standing in for since 2026-08-04.

Measured values when it passes:

```
DeviceTC.Instance.DeviceName        RL78G13
DeviceTC.Instance.PrjCompiler       CCRL
DeviceTC.Instance.ModuleList.Count  12
CPProjectManager.ProjectMap.Count   1
AppliletProject.MCUName             r5f100le
```

---

## Output verification

The working copy was tampered with in advance, planting two independent signals:

- `r_cg_port.c` overwritten with a 127-byte sentinel string → tests "will it get rewritten"
- `r_cg_cgc.c` deleted outright → tests "will it get rebuilt"

Result:

```
generateError : null
created       : r_cg_cgc.c            (4,193 bytes, rebuilt successfully)
changed       : all other 12 files    (r_cg_port.c 127 → 4,032 bytes)
```

Byte-for-byte diffed against the original GUI-generated fixture, the differences across all 13 files fall ~~**entirely**~~ **almost entirely** within the header comment
(🔴 **not entirely — one register write is missing**, and the next subsection is about it. The word "entirely" was
contradicted twelve lines below by this same document from the day it was written, and it is the sentence a reader
quotes as proof that the headless route reproduces GUI output. It does not: it reproduces it *except* for exactly the
class of difference — a dropped register write — that the comparison exists to catch):

| Difference | Old (fixture, 2015) | New (this run, 2023) |
|---|---|---|
| Disclaimer typo | `WARRANTIESREGARDING` | `WARRANTIES REGARDING` |
| Copyright year | `2011, 2015` | `2011, 2023` |
| Generator version | `V2.03.01.03 [30 Jan 2015]` | `V2.05.07.02 [17 Nov 2023]` |
| Generation date | `2015/02/03` | `2026/8/4` |

The fixture was generated by the 2015 CG, and the device library installed on this machine is the 2023 version,
so the header differences are expected.

### The only functional difference (cause not yet settled)

`r_cg_port.c` is missing one line:

```c
PU4 = _01_PUn0_PULLUP_ON;
```

This setting **does exist** in the project file: `PortP4.P40.Pull_up = used`,
but the same pin's `PortP4.P40.Operation = unused`.
Of 290 PORT settings, only this one differs, and P40 is precisely **TOOL0 (the on-chip debug pin)**.

**Settled (2026-08-05)**: `Pull_up = used` paired with `Operation = unused` is a **contradictory pair of settings**,
and the 2023 generator does not emit it. Changing P40's `Operation` to `input` brings that line straight back.

```
P40 Pull_up=used, Operation=unused   ->  (no PU4)
P40 Pull_up=used, Operation=input    ->  PU4 = _01_PUn0_PULLUP_ON;
```

The 2015 generator emits it as-is, the 2023 one doesn't — ~~the newer version added this contradiction check; it got stricter, not defective.~~

> ⚠️ **The version attribution does not follow from the experiment** (flagged
> 2026-08-17). Two variables differ between the two observations — **generator
> version** (2015 vs 2023) *and* **route** (GUI vs headless) — and the control
> that separates them is listed **unchecked in this very document**:
> *"[ ] Control experiment: GUI-generated output from the 2023 device library
> (needs one human click)"*.
>
> All five rows of the PU4 matrix ran through the **headless** route on the
> **2023** library. So what they establish is real and useful: **the
> `Operation`/`Pull_up` pair decides the output.** What they do not establish is
> that *the version* is what changed.
>
> ✅ **Updated 2026-08-17 — the route half is settled, and it did not need the
> click.** A GUI-made G14 project on this machine already had GUI-generated PORT
> output from the 2023 library; regenerating it headlessly with nothing changed
> reproduced it **identically outside the header**, `PU4` line included. So the
> headless bootstrap does not suppress PORT output, and that hypothesis is now
> the unlikely one. See [pu4-mystery-resolved.md](pu4-mystery-resolved.md).
>
> ⚠️ **The version half cannot be settled here at all**, and the checklist item
> below is mis-specified: only the 2023 library is installed, and no comparable
> 2015 engine DLL survives on this machine. A GUI click separates *route* — now
> done — and nothing available separates *version*. **So drop "the newer version
> added this check" as an explanation rather than waiting on an experiment that
> would not have tested it.**

For the full experiment matrix (five combinations, including two counter-intuitive results) and where the earlier static-decompilation investigation went wrong,
see [`pu4-mystery-resolved.md`](pu4-mystery-resolved.md).

**Practical rule: to get a pull-up, set that pin's `Operation` to `input`.**
Setting only `Pull_up` leaves the setting sitting in the project file without it ever showing up in the generated code, and with no warning at all.

---

## Known teardown noise

After the script finishes, CS+ throws this on shutdown:

```
System.NullReferenceException
   at CodePartTool.Deactive()
   at CodePartTool.Dispose(Boolean)
   at Projects.Project.Dispose(Boolean)
   at ProjectManager.set_CurrentProject(Project)
   at ProjectManager.ForceCloseProject(Project, ProjectCloseReason)
```

This happens during the teardown phase **after** the script's output is already complete — the tool we hooked up manually
never went through the GUI's full lifecycle, so `Deactive()` is missing some object it expects to exist.
Same category as the exit-time crash from `/bb <a nonexistent build mode>`: **the output is already complete, it doesn't affect the result**.

Handled the same way as §1.1 — parse stdout, don't use the exit code as the criterion.

---

## Progress

- [x] Wrapped as an MCP tool (`csplus_generate_code`), with safety gate and backup  **2026-08-05**
- [x] Verified the full loop of "modify `<SETTING>` → generate"  **2026-08-05**
- [x] Behavior under `Overwrite` mode  **2026-08-05**
- [x] The hypothesis about the `PU4` line — **overturned**, and the real cause has also been settled (see above:
      `Pull_up = used` paired with `Operation = unused` is a contradictory pair of settings). This item originally said
      "still unsettled", contradicting the text above; corrected
- [x] Control experiment: GUI-generated output from the 2023 device library ~~(needs one human click)~~
      **Done 2026-08-17, no click needed** — a GUI-made G14 project already carried it. Headless
      regeneration of that project, nothing changed, is **identical outside the header** including the
      `PU4` line, so the route is not what drops it.
      ⚠️ This item was also mis-specified: it was being kept as the thing that would settle *version*,
      and it never could. Only the 2023 library is installed and no 2015 engine DLL survives here, so
      **no experiment available on this machine separates the two generator versions.**
- [x] Whether other devices (RL78/G14, etc.) go through the same path  ~~**Partially**: the generic path works,
      the CG path gets stuck elsewhere (`ProjectKind` has no Code Generator member).~~
      🔴 **Fully — closed 2026-08-16, and the blocking half was wrong.** "The Python API has no entry point for
      the Code Generator checkbox" was true of `ProjectKind`; it was **not** true of the API.
      `csplus_create_project` grew a `withCodeGenerator` option that attaches the payload directly, so no
      GUI-built project is needed. **Fourteen family stems** are measured configuring and generating, G14
      (`R5F104AA`) among them. See [rl78-peripherals-matrix.md](rl78-peripherals-matrix.md).
      ⚠️ Left stale here long enough to matter: read as written, it says headless generation only works on
      GUI-built G13 projects — so you would not pass `withCodeGenerator: true`, and would then tell a user
      their G14 / F13 / L12 part cannot be code-generated headlessly.
- [x] First-time enabling of a peripheral that has never been configured (the `.mtpj` doesn't even have a `<SETTING>` block)
      **2026-08-05, all 12 peripherals passed**, wrapped as `csplus_enable_peripheral`. See CLAUDE.md §1.2c

### The full loop (measured)

`.mtpj`'s `PORT.PortP6.P63.Output_value` changed from `0` to `1` — the file differs by only **1 byte** —
then generated:

```
before:  P6 = _04_Pn2_OUTPUT_1 | _00_Pn3_OUTPUT_0;
after:   P6 = _04_Pn2_OUTPUT_1 | _08_Pn3_OUTPUT_1;
```

Then built: `0 error, 0 warning`, both `.abs` and `.mot` were produced.

### Generation is deterministic (measured 2026-08-05)

Code Generator **rewrites every file it owns, every single time**, but the output is deterministic:

| Scenario | Files with content differences |
|---|---|
| Change nothing, generate again the same day | **0 / 13** |
| Generate again after crossing midnight | 13 / 13 (only the header's `Creation Date` line) |
| Change one PORT setting, then generate | **1 / 13** (`r_cg_port.c`) |

So a report of "all 12 files got rewritten" **carries no information by itself**.
`csplus_generate_code` therefore also reports `changedBeyondHeader` —
comparing after stripping out the `* Creation Date:` line, which is what actually tells you "what really changed".

### `Overwrite` mode (measured)

For the same `r_cg_port_user.c`, with one string planted inside the marker and one outside, switching `GenerateType` to `Overwrite`
and generating once:

| Marker location | Merge | Overwrite |
|---|---|---|
| **Inside** the user code marker | 12/12 survive | **0 survive** |
| **Outside** the marker | 0/12 survive | 0 survive |

`csplus_generate_code` therefore refuses by default in `Overwrite` mode;
it only proceeds with `allowOverwriteMode: true`. The backup-restore path was verified at the same time.
