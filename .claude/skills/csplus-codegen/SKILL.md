---
name: csplus-codegen
description: >-
  Change peripheral settings or regenerate r_cg_*.c through CS+'s Code Generator. Load this before csplus_generate_code, csplus_enable_peripheral, csplus_set_peripheral_config or csplus_peripheral_settings. It carries the safety gate that must not be skipped -- an engine with no device loaded generates wrong-register code and reports no error at all -- plus what Overwrite mode destroys, where the enable switch actually lives, and the three traps in the enable sequence that fail silently.
---

The protection rule itself stays in CLAUDE.md §1.2, because an agent editing
`r_cg_port_user.c` is doing ordinary editing and would never think to load a
code-generation skill. What is here is everything needed once you actually
drive the generator.

**Read `csplus_list_user_code_regions` before touching any generated file** —
it reports the project's output mode, and the answer changes what survives.

---

### 1.2b The safety gate is not optional: `Generate()` does not fail when no device is loaded

This is the one place on the whole generation path that **silently gives a
wrong answer**.

Calling `Generate()` with the device not loaded raises nothing and returns no
failure. It just uses the wrong register model and produces code that
**compiles, links, flashes, and is wrong on silicon**.

So before generating, `csplus_generate_code` must confirm that the device the
engine reports independently matches the one the `.mtpj` declares:

```
projectBound     the engine's ProjectMap really holds this project object
mcuMatches       AppliletProject.MCUName == the .mtpj's <DeviceName>   ← the decisive one
familyMatches    Device.DeviceName == the root tag of the CG payload
modulesLoaded    ModuleList.Count > 0
compilerSelected PrjCompiler is non-empty
```

`mcuMatches` is the key: the chip name is derived by **two entirely independent
paths**, so agreement means the device library really did load for this project
rather than falling back to a default.

The gate is implemented twice on purpose — the TypeScript copy is the testable,
explainable one, and the copy inside the script is the only one that can
actually stop `Generate()`. `crossCheckGate()` checks the two agree.

---

### 1.2's output mode: whether user code survives depends on this

CLAUDE.md §1.2 says user code only survives between the markers. **That rule
depends on the project's output mode**, set in the `.mtpj` as
`<GenerateType Name="GenerateType" Text="..."/>` (inside the escaped Code
Generator block):

| Mode | Behaviour | Do the markers protect anything? |
|---|---|---|
| `Merge` | merges only between the markers | ✅ yes (measured 2026-08-04) |
| `Overwrite` | rewrites the whole file | ❌ **no — even inside the markers is lost** (measured 2026-08-05) |
| no output | leaves an existing file alone | ✅ yes (but not permanently) |

The `Overwrite` cell used to be an inference; it is now a measurement. One
`r_cg_port_user.c`, one string planted inside the markers and one outside,
switched to `Overwrite` and generated once:

```
MARKER_INSIDE_USER_REGION    0 occurrences
MARKER_OUTSIDE_ANY_REGION    0 occurrences
```

So `csplus_generate_code` **refuses by default** in `Overwrite` mode and needs
`allowOverwriteMode: true`. The backup still recovers it (restore verified).

`readGenerateMode()` reads the mode, and `csplus_list_user_code_regions` and
`csplus_check_generated_code` change their advice accordingly. **Call them
before touching any generated file.**

---

### 1.2c The switch that enables a peripheral is not in the `.mtpj` (measured 2026-08-05, all 12 peripherals)

A peripheral that has never been configured can still be enabled headlessly,
with `csplus_enable_peripheral`.

**For a peripheral that has a macro, the switch is not any flag in the project
file.** All three of these were changed on WDT, and **none of them did
anything**: the outer `<WDT SetFlag>`, the inner `<WDT SetFlag MacroName>`, and
the peripheral's own `Operation` setting.

> ⚠️ **Do not read that as "no flag in the project file ever enables a
> peripheral"** — it was measured on the 12 peripherals that have a macro, and
> it does not generalise. **DMAC has no macro and no controls, and those exact
> three things are its only switch**: `<DMAC SetFlag>` False→True, each
> `R_DMAC*_Create InUse` 2→1, and a `<DMA0>` block whose single key is
> `Operation` / `MODULE_USED` / `DMA_MODULE_USED` depending on the part. That is
> `src/core/dmac-enable.ts`, measured generating on 8 families
> ([docs/rl78-dmac.md](../../../docs/rl78-dmac.md)). ADC is a second
> counterexample of the milder kind: the `.mtpj` setting `ADC.AD_convertion =
> used` is what turns an empty `R_ADC_Create` into a real one.
>
> The blanket negative cost DMAC a week of being filed as "genuinely stuck",
> because a peripheral the engine route cannot reach reads as impossible rather
> than as needing the other route.

The real gate is **each function's own `InUse`**, which `dev.GetFuncNode(module)`
shows plainly:

```xml
PORT: <r_cg_port.c InUse="1"><R_PORT_Create InUse="1"/>   emitted
WDT:  <r_cg_wdt.c  InUse="0"><R_WDT_Create  InUse="0"/>   not emitted
```

The sequence (`src/scripts/peripheral-enable-script.ts`):

```python
dev.SetModuleUse(name, True)
dev.GetModuleMacros(mod)      # creates the MacroControl; it was None
dev.GetSetting(mc)            # ★ see trap ② below
for f in files: dev.SetFileUsage(f, True)
for fn in funcs: dev.SetFuncUsage(fn, True)   # ★ see trap ① below
dev.SaveSetting(mc); dev.SaveModule(mod, True)
project.Save(); tool.Generate(); project.Save()   # ★ see trap ③ below
```

**Trap ①: `SetFuncUsage` has two two-argument overloads.** The other one takes a
`StringCollection`, and picking it **silently does nothing** — `GetFuncUsage`
stays 0 and the generated file is an empty skeleton. Always choose the overload
by argument type, never by argument count.

**Trap ②: the control `GetModuleMacros` creates is in a blank default state.**
Saving without `GetSetting` first writes those defaults over an **already
configured** peripheral. Measured: doing this to a project with PORT configured
made `R_PORT_Create` disappear entirely while all 290 PORT settings stayed in
the file — **the diff shows no sign of the damage**.

**Trap ③: save again after generating.** Code Generator adds the files it
creates to the project, but only in memory. The `Save()` before generation
cannot capture that, so the files end up on disk and in `File.Information()` but
not in the `.mtpj` — and the next time the project is opened they are not
compiled.

---

### The complete peripheral loop (proven end to end, 2026-08-05)

```
csplus_peripheral_settings      read the existing settings and paths
csplus_enable_peripheral        enable a never-configured peripheral (generates and registers the files)
csplus_set_peripheral_config    edit <SETTING> (touches only that attribute's bytes, and confirms the engine accepted it)
csplus_generate_code            regenerate r_cg_*.c/h
csplus_build                    confirm it compiles
```

Measured: `PORT.PortP6.P63.Output_value` changed from `0` to `1` left the
`.mtpj` differing by **one byte**; after regeneration `r_cg_port.c` went from
`_00_Pn3_OUTPUT_0` to `_08_Pn3_OUTPUT_1`, and the build had 0 errors and 0
warnings.

### Enabling a peripheral is not the same as the peripheral being in use (measured 2026-08-14)

`csplus_enable_peripheral` produced `r_cg_adc.c` and `r_cg_adc.h`, registered
them, and the build was clean. The driver was also **empty**:

```c
void R_ADC_Create(void)
{
    R_ADC_Create_UserInit();
}
```

Not one register written. The reason is a setting the enable does not touch:

```
ADC.AD_convertion = "unused"
```

Set it to `"used"` and regenerate, and the same function fills in --
`ADCEN = 1U`, `ADM0`, the interrupt priority, `PM2 |= 0xFFU` for the analog
pins. So the files existing, being registered, and compiling are **four
separate claims from the peripheral being configured**, and the first three can
all be true while the fourth is false with nothing reporting it.

Same shape as the `Pull_up` trap: a setting on a thing whose operation is off
emits nothing and does not complain. When checking that a peripheral is really
configured, read the generated `R_*_Create` rather than the file list.

### A peripheral's settings are a form, not a string table (measured 2026-08-15)

This is the mechanism behind §1.2d, and it decides which peripherals can be
configured at all.

The macro object holding a peripheral's settings is a **WinForms UserControl**.
Every setting is a real combo box, check box or radio button; `GetSetting`
pushes the stored values into those controls and `SaveSetting` reads them back.
A value the engine "cannot represent" is one that matches no item, so it is
dropped and the previous selection stands -- silently, because nothing was ever
asked a question it could answer.

Which is why `ADC.AD_convertion = "used"` works and `IT.Operation = "enable"`
cannot: the first is a value in a list, the second is a pair of radio buttons.
Seven spellings of "on" were tried and the engine kept `disable` every time.
Read out of the live engine on an RL78/G14:

```
IT   chkINTIT   [CheckBox]    checked=true   "Detection of interval signal (INTIT)"
     cmbScale   [ComboBox]    accepts: "ms", "us", "ns"
     txtValue   [TextBox]     value="100"
     rdoUnused  [RadioButton] checked=true
     rdoUsed    [RadioButton] checked=false
```

So the permitted values **can be listed** -- they are the control's items.
`tools/device-survey/verify-peripherals-controls.mjs` does both the listing and
the writing; [docs/rl78-peripherals-controls.md](../../../docs/rl78-peripherals-controls.md)
holds the measurements. Three things have to be right:

**Clear the sibling radio by hand.** WinForms applies mutual exclusion only once
a control has a window handle, and a headless one never gets one. Checking
`rdoUsed` leaves `rdoUnused` checked as well, and `SaveSetting` then throws
`System.ArgumentException: an item with the same key has already been added`.
Reproduced on a clean project -- though the same sequence has also completed
with nothing to clear and no throw, so the trigger is not fully pinned down.

**Match on the control's `Text`, not its name.** `rdoUsed`, `rdoPclEnable` and
`rdoEnable` are three names for one idea and all three read `"Used"`. Do not
generalise past that: taking *the first* radio labelled "Used" picks the clock
monitor on CGC, which pulls in the flash data library and fails to build for
want of `pfdl.h`. Name the control per peripheral, or report it as unidentified.

**`PerformClick()` does nothing.** The control is not visible, so the call is a
no-op and the radio does not move. Assign `.Checked` instead.

### CS+ can generate code that does not compile (measured 2026-08-15)

Worse than §1.2d, and from the same root -- an inconsistent configuration that
nothing validates:

```
r_cg_cgc.c:63: error E0520020: Identifier "_00_CGC_RTC_CLK_FSUB" is undefined
```

The generated `.c` referenced a macro the **generated `.h` does not define**.
CS+ defaults the RTC/IT clock to fSUB while leaving the sub-clock oscillator
stopped, so the header emits only `_00_CGC_RTC_CLK_NO` and `_10_CGC_RTC_CLK_FIL`
while the source asks for `_FSUB`. No warning anywhere.

Selecting `"15 (fIL)"` in `cmbRTCclock` makes the two agree and the project
builds. The general lesson: **a peripheral needs a clock that actually exists**,
and generation will not tell you it does not. Always build after generating --
"the driver writes registers" and "the project compiles" are separate claims.

### A rejected value is sometimes the tool being right (measured 2026-08-14)

`ADC.Resolution = "12bit"` is refused on an RL78/G14, and that refusal is
correct: the generated header defines only

```c
#define _00_AD_RESOLUTION_10BIT  (0x00U)
#define _01_AD_RESOLUTION_8BIT   (0x01U)
```

There is no 12-bit conversion on that part. `"8bit"` is accepted, survives the
round trip, and the macro is then referenced by the driver.

This is §1.2d working as intended rather than a limitation: the engine would
have taken `"12bit"` silently and configured something else. A refusal here is
worth reading before assuming the tool is in the way.

The writer (`src/core/peripheral-write.ts`) is **surgical**: it replaces the
byte range of a single attribute value directly in the original half-escaped
text, with no unescape → DOM → re-serialise round trip. The reason is that
nobody can review that 99 KB `DIR` block, and any re-serialisation produces
unreviewable noise in the diff.
