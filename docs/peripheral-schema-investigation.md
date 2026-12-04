# Peripheral settings schema investigation

Investigation date: 2026-08-04
Continues: the earlier "Code Generator automation" investigation.

---

## Conclusion up front

**No single, complete, plain-text "setting name -> legal values" table was found.**
But by cross-referencing two independent sources, **a usable schema has been reconstructed**
(this document + `docs/data/peripheral-schema-RL78G13.json`):

1. **The `<SETTING>` blocks in `.mtpj` files themselves** -- the two official Renesas RL78/G13
   sample projects (not our fixture, but the factory samples under
   `CC\SampleProjects\RL78\` in the CS+ install directory) are already ground truth for
   "setting names + values that actually occurred".
2. **The WinForms designer `.resources` embedded in
   `CC\Plugins\CodePart\<Device>\<Peripheral><Device>.dll`** -- listing the `Items` and `Text`
   of every control (ComboBox/RadioButton/CheckBox) on each peripheral's settings screen, usable
   to infer the legal value domain (e.g. how many options a dropdown has, what each option
   displays).

Cross-referencing the two, the schemas for four peripherals -- WDT, CGC, PORT (per pin), and TAU
Interval -- have already been reconstructed to the level of "setting name + legal value domain +
corresponding UI control"; see the tables below and the JSON.

**A plain-text lookup table genuinely does not exist** -- this fact is itself worth recording
below, so it doesn't need to be re-investigated later.

---

## Key finding: the real folder is `Plugins\CodePart`, not `Plugins\CodePart2`

The earlier investigation only checked `Plugins\CodePart2\` (the newer architecture,
serving newer devices such as RL78G10/G11/G1C~G1H/H1D/I1B~I1E/L13/L1A/L1C).
**An older model like RL78/G13 uses another, earlier architecture:
`Plugins\CodePart\RL78G13\`**:

```
CC\Plugins\CodePart\RL78G13\
    DevRL78G13.dll     ← device layer: Entry.xml + RL78G13.xml (pin/interrupt/MACRO topology, not the SETTING schema)
    WdtRL78G13.dll      ← WDT peripheral
    SystemRL78G13.dll   ← CGC (clock generator; the internal code name is "System", not "CGC")
    PortRL78G13.dll      ← PORT
    TauRL78G13.dll       ← TAU (includes 9 sub-modes: Interval/Pwm/OneShot/Square/...)
    SauRL78G13.dll        ← Serial (UART/CSI/IIC share the same SAU)
    AdRL78G13.dll, RtcRL78G13.dll, IicaRL78G13.dll, IntpRL78G13.dll, 
    IntervalTMRL78G13.dll, KeyRL78G13.dll, LvdRL78G13.dll, PclbuzRL78G13.dll, DmaRL78G13.dll
CC\Plugins\CodePart\CodeCommonLibrary.dll   ← shared controls (_78K0RIntPRCombo etc.), no schema data
```

Each `.dll` embeds 2-3 `.resources`: one is WinForms designer data (the `.resx` saved out of
`InitializeComponent` -- control names/positions/Items/Text), and one is usually named
`Properties.Resources.resources`, containing three `byte[]`s (`_c` / `_h` / `_user_c`), which
turn out to be **the templates that generate `r_cg_xxx.c` / `.h` / `_user.c`** (written in
Renesas's internal template syntax using constructs like `[!if XXX]` `[!module XXX]`) -- neither
UI nor a SETTING schema, but it confirms that the user-code markers referenced in CLAUDE.md §1.2
(`[!usercode code]`) are expanded from here.

---

## Investigation method: cross-referencing two sources

### Source 1: the `<SETTING>` blocks of the two official sample projects (ground truth)

Besides `fixtures/sample-project/RL78_G13_Tutorial_Basic_Operation_CC.mtpj`, the CS+ install
directory itself also ships another RL78/G13 sample, and **its peripheral settings content
differs and complements the fixture's**:

```
C:\Program Files (x86)\Renesas Electronics\CS+\CC\SampleProjects\RL78\
    RL78_G13_Tutorial_Basic_Operation_CC\RL78_G13_Tutorial_Basic_Operation_CC.mtpj   (= our fixture)
    RL78_G13_Tutorial_Analysis_CC\RL78_G13_Tutorial_Analysis_CC.mtpj                  (newly found; the CGC settings have 39 more keys)
```

Both `<SETTING>` blocks contain **genuinely occurring** setting names/values, not guesses.
The Analysis project's CGC block is more complete than Basic_Operation's (39 keys vs. fewer),
and the PORT block lists every pin individually (P00, P01, ... each repeating the same set of
5 keys).

### Source 2: the WinForms designer `.resources` embedded in each per-peripheral DLL

Using `System.Reflection.Assembly.LoadFrom` + `System.Resources.ResourceReader` to read each
`.resources` stream into key/value pairs, keys of the kinds `>>xxx.Name`, `xxx.Text`,
`xxx.Items0..N` describe each control on the settings screen:

- RadioButton groups (e.g. `rdoUsed`/`rdoUnused`) -> usually correspond to an enable/disable-type
  setting, with the legal value domain being these buttons themselves, `.Text` being the English
  display text
- ComboBox's `.Items0..N` -> the legal value domain is however many options this dropdown has
  (values are usually 0-based indices)
- CheckBox's `.Text` -> usually corresponds to a used/unused-type boolean setting

**Cross-referencing method**: take a real `<setting name="X" value="Y">` from source 1, and in
source 2's designer resources find which control's behaviour/option count/display text matches,
thereby confirming X's legal value domain. For example, WDT's `Overflow_time value="7"` matches
`cmbClkSelect` having 8 `.Items` (index 0-7), and `Interval_interrupt_priority value="3"` matches
`cmbPriority` (`_78K0RIntPRCombo`, 4 priority levels).

---

## Complete WDT schema (6 settings, consistent across both sample projects)

| setting name | example value | legal value domain | corresponding UI control |
|---|---|---|---|
| `Operation` | `unused` | `used` / `unused` | `rdoUsed` / `rdoUnused` |
| `Overflow_time` | `7` | `0`-`7` (8 indices) | `cmbClkSelect`: 4/9/17/34/137/546/1092/4369 (2^6..2^16 / fIL) |
| `Window_opening_time` | `2` | `0`-`2` (3 indices) | `cmbWinOpen`: 50/75/100 (%) |
| `Standby_operation` | `enable` | `enable` / `disable` | `rdoOperationEnable` (Enabled) / `rdoOperationStop` (Stopped) |
| `Interval_interrupt` | `use` | `use` / `unuse` | `chkInterrupt` (enables the INTWDTI interrupt) |
| `Interval_interrupt_priority` | `3` | `0`-`3` (4 levels) | `cmbPriority`; the `r_cg_wdt.c` template maps this to High/Level1/Level2/Low |

Source: `fixtures/sample-project/...mtpj` lines 5382-5389;
the Analysis sample has `SetFlag="False"` for WDT, with no `<SETTING>` block (unconfigured),
so WDT currently has only one piece of ground truth, but all 6 keys and their legal value domains
have been cross-verified via the UI resource.

## CGC (clock generator) schema summary (39 settings, taken from the Analysis sample)

CGC is the largest of the 12 peripherals; the complete set of 39 keys is listed under
`peripherals.CGC` in `docs/data/peripheral-schema-RL78G13.json`. A few examples:

| setting name | example value | legal value domain | corresponding UI control |
|---|---|---|---|
| `PIOR_Setting` | `FIX` | `FIX` / unknown | `btnPIOR` (**the only** setting name found directly in the DLL's raw bytes as plain text) |
| `VDD` | `VDD0` / `VDD5` | `VDD0`-`VDD5` (6 voltage modes) | `rdoVDD0`..`rdoVDD5` |
| `EVDD` | `EVDD1` / `EVDD2` | `EVDD1`-`EVDD5` (5 modes) | `rdoEVDD1`..`rdoEVDD5` |
| `RESET_PIN_USED` / `RESET_PIN_UNUSED` | `true` / `false` | `true` / `false` | `rdoResetUsed` / `rdoResetUnused` (a mutually exclusive pair) |
| `Trace` | `Used` | `Used` / `Unused` (note the capitalisation, unlike other keys) | `rdoTraceUsed` / `rdoTraceUnused` |
| `Emulator` | `E1` | `E1` (E1/E20) / `E2` / `E2 Lite` | `rdoE1_E20` / `rdoE2` / `rdoE2Lite` |

A few keys (`HighSpeedSystemStable`, `High_speed_system_clock_frequency`, `CPU_clock`,
`RAMArea`) could not be matched to a corresponding option-list control in the resources; the
JSON marks these as `"legalValues": ["unknown ..."]` -- using them would require a separate
empirical check (change the UI once, save, diff).

## PORT (per pin) and TAU Interval schema summary

Also placed in the JSON; highlights:

- **PORT** has a fixed set of 5 keys per pin: `Operation` (~~`unused`/`in`/`out`~~ — see below), `Pull_up`,
  `TTL_buffer`, `N-ch_open-drain` (all `used`/`unused`), `Output_value` (`0`/`1`).

  > 🔴 **`in` and `out` were inferred from the control names `rdbIn`/`rdbOut`, and
  > are wrong** (corrected 2026-08-17). The sample projects only ever show
  > `unused`, so nothing here was observed. Sweeping every GUI-made project on
  > this machine, the only `Operation` values that occur are **`unused`, `used`
  > and `disable`** — `in` and `out` appear nowhere in any measured output in this
  > repository.
  >
  > The one spelling measured to *work* is **`input`**: setting
  > `PORT.PortP4.P40.Operation = input` is what brings the `PU4` line back
  > ([pu4-mystery-resolved.md](pu4-mystery-resolved.md)). Do not copy the value
  > set above — read the control and press it by label.
- **TAU Interval mode** (`TAU0/Channel0/TAUInterval0`) has 14 keys, including `OperationMode`
  (16bits/both8bits/high8bits/low8bits), `Count_clock`, `Interval_value`, and 4
  interrupt-related keys.
  **TAU also has 9 other sub-modes** (PWM/OneShot/Square/...), each with its own `.resources`
  (`TauPwm.resources` etc. inside `TauRL78G13.dll`); only the Interval mode was deeply verified
  this time, but the key list for the remaining sub-modes could be filled in using the same
  method -- not done yet.

---

## Investigation method and dead ends (no need to re-check these later)

Continuing from the three items already ruled out (`*_common.xml`,
`RL78_CG_en.xml`, a global grep for `Overflow_time`), this pass **added the following
exclusions**:

| checked | method | result |
|---|---|---|
| `CodeGeneratorEngine.dll` (top level) | `GetManifestResourceNames()` + rg scanning raw bytes (both UTF-8 and UTF-16LE) | no literal string like `Overflow_time` at all |
| `CodePart2.dll` (top level) | same as above | same, none |
| `CubeSuitePlugin.dll` | same as above | same, none |
| `CodeCommonLibrary.dll` (under `Plugins\CodePart\`, referenced by the WDT designer resource as a shared assembly) | same as above + enumerated all 17 embedded resources (all shared controls/TypeConverters, no XML/schema data) | none |
| `Plugins\CodePart\RL78G13\WdtRL78G13.dll` | raw-byte UTF-8/UTF-16LE search for `Operation`/`Overflow_time`/`Window_opening_time`/`Standby_operation`/`Interval_interrupt`/`Interval_interrupt_priority` | **only the generic word `Operation` was found (in AdRL78G13.dll, clearly used for something else); the other 5 setting names do not exist in any byte of the file at all** |
| `Plugins\CodePart2\Addins\Devices\RL78G10\WdtRL78G10.dll` (the newer architecture, used for cross-checking) | the same byte-level search + an embedded `MacroResourceInfo.xml` (only 3 lines, recording that this macro depends on the `fIL` clock, not a setting schema) | `Overflow_time` likewise not found |
| `DevRL78G13.dll`'s embedded `RL78G13.xml` (153,879 bytes, initially thought to be a major find) | read in full and searched for the keywords `setting`/`Overflow_time` | **this XML is device topology data** (pin/chip combinations, interrupt-ISR-name mapping, generated-file structure), whose tail happens to be the raw data source for the `.mtpj` `<MACRO>` block (fields can be matched one to one), **but it contains no legal-value-domain data of the kind `<SETTING>` needs at all** |

**Methodology note**: byte-level searches for UTF-16LE must watch out for "alignment" -- if you
decode the entire file's raw bytes with `Encoding.Unicode.GetString()` starting from offset 0 and
then look for a substring, then as soon as the string's actual starting byte offset is odd, the
pairwise decoding is thrown off entirely, producing false negatives. **The correct approach** is
to run a regex over the raw bytes with ripgrep (`rg -a` + hex escapes `\x00`), or to use
`ISO-8859-1`/Latin1 for a 1:1 byte-to-char mapping and then search for the substring -- both work
at the byte level and are unaffected by alignment. `PIOR_Setting` was only verified inside
`SystemRL78G13.dll` after switching to this corrected method (also the **only** case in the
entire investigation where a setting name's plain text was found directly inside a DLL).

**Conclusive judgment**: setting-name strings (like `Overflow_time`) are almost entirely absent
from the compiled assemblies, but UI control names, Text, and Items are all fully present. A
~~reasonable inference is that CS+'s Code Generator engine translates control state into
setting-name strings at **runtime** via some data-binding or reflection mechanism (e.g. through a
GUID/index lookup table, or some other resource we haven't found), rather than these being
statically compiled into these DLLs.~~

> ⚠️ **A mechanism invented to explain a negative search, and a simpler one was
> already measured in this same round** (flagged 2026-08-17). The parenthetical
> admits the resource was never found, which is the tell.
>
> What was actually observed: `MacroSetting.ChangeFromXML` consumes the `.mtpj`'s
> `<SETTING>` block directly and `MacroControl.GetSetting` hands one back. **The
> names come from the project file, not from a lookup table** — so there is
> nothing needing a runtime translation layer to explain. Prefer the measured
> account. `PIOR_Setting` is the sole exception, showing that at least
some setting names really are hardcoded into a specific peripheral's DLL, but there is no
discernible pattern, and it cannot be assumed other peripherals behave the same way.

---

## Reproducible commands

After upgrading CS+, rerun the following PowerShell to re-enumerate all embedded resources of a
given peripheral DLL (swap in the corresponding path for the new version;
`CC\Plugins\CodePart\<Device>\` is for older-architecture devices,
`CC\Plugins\CodePart2\Addins\Devices\<Device>\` is for newer-architecture devices, both use the
same set of commands):

```powershell
# 1. List which resources are embedded in a given peripheral DLL
$dll = "C:\Program Files (x86)\Renesas Electronics\CS+\CC\Plugins\CodePart\RL78G13\WdtRL78G13.dll"
$asm = [System.Reflection.Assembly]::LoadFrom($dll)
$asm.GetManifestResourceNames()

# 2. Read a WinForms designer .resources into a key => value text dump
#    (.Name / .Text / .Items0..N are the clues for controls and legal value domains)
$stream = $asm.GetManifestResourceStream("RenesasElectronics.MicomTool.CodeGenerator.MacroCtrl.Wdt.resources")
$reader = New-Object System.Resources.ResourceReader($stream)
$enum = $reader.GetEnumerator()
while ($enum.MoveNext()) {
    $val = if ($enum.Value -ne $null) { $enum.Value.ToString() } else { "" }
    "$($enum.Key)`t=>`t$val"
}
$reader.Close()

# 3. Check the raw bytes for whether a given setting-name literal string exists (check both UTF-8 and UTF-16LE)
#    Correct approach: byte-level regex, don't decode the whole file to a string first (see the alignment note above)
rg -a -c "Overflow_time" WdtRL78G13.dll                                              # UTF-8
rg -a -c 'O\x00v\x00e\x00r\x00f\x00l\x00o\x00w\x00_\x00t\x00i\x00m\x00e' WdtRL78G13.dll  # UTF-16LE

# 4. Find setting names/values that genuinely occurred in official sample projects (ground truth)
#    The CS+ install directory itself ships several samples, not just our fixture
Get-ChildItem "C:\Program Files (x86)\Renesas Electronics\CS+\CC\SampleProjects" -Recurse -Filter *.mtpj
```

Or use ripgrep to find all `.dll`s under a given peripheral architecture at once:

```bash
find "C:\Program Files (x86)\Renesas Electronics\CS+\CC\Plugins\CodePart\<DEVICE>" -maxdepth 1 -iname "*.dll"
```

---

## Suggested follow-ups (not done; could be done for more completeness)

- The key lists for TAU's remaining 9 sub-modes (Pwm/OneShot/Square/...), same method as
  Interval, just not yet run through one by one
- ~~The six peripherals currently at `SetFlag=""` -- Serial (SAU/IICA), ADC, RTC, IT, PCLBUZ, DMAC,
  LVD, INTC -- neither official sample has ever configured them, so there is no ground-truth
  `<SETTING>` to compare against at all -- the legal value domain can only be guessed from the
  designer resources, with lower accuracy; a real project that has configured these peripherals
  would need to be found separately (or someone would need to configure one manually in the GUI
  and save it) to establish ground truth~~
- ~~The 4 keys marked `unknown` in CGC (`HighSpeedSystemStable` etc.) need someone to change the
  value once in the GUI, save, and diff, to confirm the legal value domain~~

  > ✅ **Both of these were overtaken, and neither needs a sample project or a human**
  > (2026-08-17). The whole premise here — that the legal values can only be
  > recovered from static resources or from a project someone already configured —
  > stopped being true once the engine could be asked directly:
  >
  > * **`csplus_peripheral_controls`** enumerates the live controls and their
  >   `Items` **out of the running engine**. That *is* the legal value domain, per
  >   part, with no guessing.
  > * **`csplus_set_peripheral_control`** sets them by text.
  > * **`csplus_set_peripheral_config`** round-trips (`GetSetting` → `SaveSetting`
  >   → `Save`) and writes the normalised state back — which is exactly the
  >   "change it once, save, and diff" the CGC item asks a human to do.
  >
  > Every peripheral named in the first bullet — Serial, ADC, RTC, IT, PCLBUZ,
  > DMAC, LVD, INTC — has since been switched on headlessly and generated a driver
  > that writes registers, on all fourteen families
  > ([rl78-peripherals-matrix.md](rl78-peripherals-matrix.md)).
  >
  > Worth keeping the shape: this section reasoned from *"the strings are not in
  > the DLLs"* to *"so the values can only be guessed"*. The strings were never the
  > place to look — **the running engine was.**
- No attempt was made at a full IL disassembly (ildasm/ILSpy) of `WdtRL78G13.dll` -- no such tool
  is available on this machine, and byte-level searching has already ruled out "the setting name
  exists as a literal in any common encoding"; a disassembly would most likely just show the
  control event handler code calling some shared serialisation function whose name lives
  elsewhere, unlikely to break through the current conclusions, so it was not done
