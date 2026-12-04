# The PU4 Mystery — Template Investigation

> 🔴 **Read this banner before the conclusion below. Experiment overturned it:
> [`../pu4-mystery-resolved.md`](../pu4-mystery-resolved.md).**
>
> `Operation` **does** decide the output. Two runs identical except
> `Operation=unused` vs `Operation=input` give **no line** vs **the line**. The IL
> reading here was right about the branch; what failed is the inference from *"this
> branch does not test `Unused`"* to *"`Operation` cannot matter"* — a branch that
> does not mention a value is not proof that no branch does.
>
> Left unedited below because the method is worth keeping. But read as written, the
> headline says the pull-up rule that actually works has been disproven — so a
> reader stops setting `Operation = input`, which is the one thing that fixes it.

**Conclusion: ~~the hypothesis was refuted~~ the hypothesis was not confirmed *by this branch* — see the banner.**

The hypothesis "the 2023 template skips the pull-up when `Operation == unused`"
**does not match** the actual decompiled conditional — the P40 special-case branch tests
`Operation == Output`, not `Operation == Unused`. Per this code's logic, the combination given in the task
(`Operation=unused`, `Pull_up=used`) should still print `PU4 = ...ON;`.

But this also means: **the real reason that line disappeared is not in this conditional** — see the "Unresolved" section at the end.
Don't misread "the hypothesis was refuted" as "the real reason is now known" — this document admits it could not find that part.

---

## Investigation subject

`PortRL78G13.dll` is the only assembly containing `PU4`-related template text:

```
C:\Program Files (x86)\Renesas Electronics\CS+\CC\Plugins\CodePart\RL78G13\PortRL78G13.dll
FileVersion    2.05.07.02
LastWriteTime  2023/11/24 11:36:54
```

The `FileVersion` **matches exactly** the "2023 engine version" number (`V2.05.07.02`) from the fixture comparison experiment,
confirming this is the exact assembly used to produce that "missing a line" output — this isn't a guess, the version numbers line up.

Method: loaded the DLL with `Reflection.Assembly.LoadFrom`, attached an `AssemblyResolve` handler pointing
at the other 2000+ DLLs under `CS+\CC` (`CodeCommonLibrary.dll`, the Infragistics family, etc.).
After successfully loading the types, walked `MethodBody.GetILAsByteArray()` one by one via reflection, hand-rolling a minimal IL disassembler
(opcode table from `System.Reflection.Emit.OpCodes`; string/field/method tokens resolved back to readable names via
`Module.ResolveString/ResolveField/ResolveMethod`). The entire process was read-only —
no method was executed, and `CubeSuite+.exe` was never launched.

## Template text (`r_cg_port.c` generation template)

Source: the `_c` entry in `PortRL78G13.dll`'s embedded resource
`RenesasElectronics.MicomTool.CodeGenerator.MacroCtrl.Properties.Resources.resources`
(plain text, opening with a `[!comment]` and copyright notice; the copyright years are indeed `2011, 2023`).

```
[!module PU_SETTING channel]
[!if not macronotuse]
[!if condition channel = 4]
[!if REG_PUn0_PULLUP]
[!if condition  REG_PUn0_PULLUP or REG_PUn1_PULLUP or ... REG_PUn7_PULLUP]
    PU#n1 = [!regor REG_PUn0_PULLUP,REG_PUn1_PULLUP,...,REG_PUn7_PULLUP];
[!endif]
[!else]
[!if condition REG_PUn1_PULLUP or ... REG_PUn7_PULLUP]
    PU#n1 = _01_PUn0_PULLUP_ON | [!regor REG_PUn1_PULLUP,...,REG_PUn7_PULLUP];
[!endif]
[!endif]
[!elif REG_PU12_VALUE]
    PU#n1 = [!REG_PU12_VALUE];
[!else]
[!if condition  REG_PUn0_PULLUP or ... REG_PUn7_PULLUP]
    PU#n1 = [!regor REG_PUn0_PULLUP,...,REG_PUn7_PULLUP];
[!endif]
[!endif]
[!endif]
[!endm]
```

The template itself only checks whether the boolean flag `REG_PUn0_PULLUP` exists / what string it holds —
the template contains no trace of the words `TOOL0`, `Operation`, `unused`. The flag value is computed on the C# side
and stuffed into a `StringDictionary` before being handed to the template engine. The real conditional lives in
`PortItem.GetExtendTag(StringDictionary)` (same DLL, type
`RenesasElectronics.MicomTool.CodeGenerator.MacroCtrl.PortItem`).

## P40's dedicated branch (decompiled IL, verbatim excerpt)

`GetExtendTag` uses shared logic for the 290 ordinary pins, but opens a separate path for `MacroName == "P40"`:

```
ldarg.0
ldfld     PortItem::pbpull
brfalse   -> 1028                    ; if pbpull is false, skip the whole section — see the next section

ldarg.0
callvirt  MacroControl::get_MacroName
ldstr     "P40"
callvirt  String::Equals
brfalse   -> 599                      ; not P40 → falls through to the ordinary-pin logic

ldarg.0
ldfld     PortItem::rdbOut
callvirt  RadioButton::get_Checked
brtrue    -> 1028                     ; Operation == Output → REG_PUn0_PULLUP is not written at all

ldarg.0
ldfld     PortItem::chkPU
callvirt  CheckBox::get_Checked
brtrue.s  -> 459
ldstr     "_00_PUn0_PULLUP_OFF"       ; Pull_up unchecked → explicitly writes OFF
br        -> 1028

; -> 459
ldfld     PortItem::rdbOut  / get_Checked / brtrue -> 1028   ; redundant re-check (always false, a compiler artifact)
ldfld     PortItem::chkPU   / get_Checked / brfalse -> 1028
; ... builds the string REG_PUn0_PULLUP = pullup_on[chan] + "_ON"        ; Pull_up checked → explicitly writes ON
```

In the same method, the ordinary-pin branch for non-P40/non-P125 pins only checks two things:

```
ldfld     PortItem::rdbOut  / get_Checked / brtrue -> skip (writes nothing)
ldfld     PortItem::chkPU   / get_Checked / brfalse -> skip (writes nothing)
; only writes REG_PUn{channel}_PULLUP = pullup_on[chan] + "_ON" if checked
```

**The only difference between the P40 branch and the ordinary branch** is this: when "Pull_up unchecked," P40 explicitly writes an
`_OFF` string (for an ordinary pin, unchecked means nothing is written at all — there's no OFF branch). Other than that,
both sides test the exact same thing — `rdbOut.Checked` (corresponding to `Operation == Output`) —
**there is no branch anywhere that checks `rdbUnused.Checked` (`Operation == Unused`)**.

In other words, as far as this `GetExtendTag` logic is concerned: `Operation=Unused` and `Operation=Input`
are the same path — as long as `Pull_up=used`, both should print `PU4 = ..._ON;`.
The combination given in the task (`Operation=unused`, `Pull_up=used`) falls on this path, and per this code
it **theoretically should print, and should not disappear**. This is the direct basis for "the hypothesis was refuted":
the condition the hypothesis described (skip when `Operation==unused`) does not exist in the code at all.

The evidence that the three `RadioButton`s `rdbIn` / `rdbOut` / `rdbUnused` correspond to `Operation`'s three states
comes from the same type's `GetPinInformation` method: `CGTerminalInformation.set_InOut(...)` is only called when
either `rdbIn.Checked` or `rdbOut.Checked` is true; when `rdbUnused` is selected,
neither call happens and the default is kept — a one-to-one match with `.mtpj`'s three `Operation` enum values (Input / Output / Unused).

## Unresolved: the earlier gate, `pbpull`

The first line of the IL above, `ldfld PortItem::pbpull; brfalse -> 1028`, is the **overall switch** for the whole section —
once `pbpull` is `false`, the P40 special case and the ordinary logic that follow are both skipped entirely;
the `REG_PUn0_PULLUP` key never even makes it into the `StringDictionary`;
the template's `[!if REG_PUn0_PULLUP]` naturally evaluates false, and the `PU4` line simply never appears at all —
**and this is independent of the values of `Operation`/`Pull_up`**. ~~This is the only explanation that can simultaneously satisfy
"the hypothesis was refuted" (the conditional never tests Unused) and "the observed behavior" (the line genuinely disappeared),~~
but it remains only a "hypothesis," because the following chain was never traced to completion:

> 🔴 **`pbpull` is ruled out as the explanation — by this sentence's own words**
> (2026-08-17). It is *independent of `Operation` and `Pull_up`*, so it **cannot
> produce a difference between two runs that differ only in `Operation`** — and
> that is exactly what rows 1 and 2 of
> [`../pu4-mystery-resolved.md`](../pu4-mystery-resolved.md) are: same pin, same
> `Pull_up`, `Operation` the only difference, different output.
>
> A constant cannot explain a variable. ⚠️ **So do not follow the closing
> instruction below** — decompiling `DeviceTC.GetDictionary("DIR_PORT")` and the
> `.DVF`/`.ti` binary formats is days of work on a gate that cannot account for the
> observation. The unidentified decision point is somewhere that *does* vary with
> `Operation`.

```
PortItem constructor:  pbpull = (style & 0x04) != 0
PortPage.InitPortPage(xpage):
    ldstr "Pullup"; call PortPage::GetAttrVal(xpage)   ← the page-level <PortP4 Pullup="?"> attribute
    (when the page-level value is empty/false, falls back to reading each pin element's own Pullup attribute)
    → folded into bit 2 of style (value 4)
Port.InitPort():
    the source of portDirNode traces to
    DeviceTC.Instance.GetDictionary("DIR_PORT")   ← this is per-device data, not template text
```

The actual contents of the `DIR_PORT` dictionary (i.e. whether P40's `Pullup` attribute is really `true`, or
doesn't appear in the XML at all) — no source file was found. Places already searched, with no hits:

- `C:\Program Files (x86)\Renesas Electronics\CS+\CC\Device\RL78\R5F100LE_common.xml`
  — has only two sections, `PININFORMATION` / `DEVICEFILEINFORMATION`, which point at the two files below;
  it does not itself contain `Pullup`/`DIR_PORT`/`P40` (searched the full ASCII text, no hits).
- `C:\Program Files (x86)\Renesas Electronics\CS+\CC\Device\RL78\Devicefile\DR5F100LE.DVF`
  — a binary file; after a `strings`-style scan (.NET `ASCII` decoding + only counting printable runs ≥4 chars),
  there is no hit at all for `PULLUP`/`Pull_up`/`TOOL0`/`PUn0`. The only hit for `PU4`
  (near offset 0x5004, the three adjacent bytes `50 55 34`) sits next to a long run of binary data
  that looks like an entry in a register-definition table (`PU4` is a genuine RL78 register name),
  more likely data used by a debugger's register view than the Code Generator's pin capability table —
  but this is only a guess; the binary format was never decoded, so it can't be confirmed.
- `C:\Program Files (x86)\Renesas Electronics\CS+\CC\Device\RL78\Terminalfile\g13_lxafx.ti`
  and other `.ti` files — never opened for parsing (unknown binary/text format, not investigated).
- `CommonResources.dll` (`CC\Plugins\CodePart\Resources\`) — only the resource names were listed;
  the contents were not individually decoded and compared against `DIR_PORT`.
- No standalone "port directory" XML file was found at all (searched
  `CC\Device\RL78\**\*dir*` and `**\*ort*.xml`, both with no results).

To settle this mystery for good, the next step would have to be: decompile the implementation of
`DeviceTC.GetDictionary("DIR_PORT")` (in either `CodeCommonLibrary.dll` or
`Ide.dll` — not pursued this time), find out the actual file format it reads, then compare against the 2015 version
(the fixture was generated by CG V2.03.01.03; no comparable version of its engine DLL survives)
to see whether P40's `Pullup` attribute value differs there. This was not done this time.

## Note: decompilation methodology (for whoever picks this up next)

> 🔴 **`ildump.ps1` is gone** (checked 2026-08-17). It was staged in a session
> scratchpad, never landed in the repo, and that directory no longer exists —
> nothing named `ildump*` survives anywhere on this machine or in git. **Every
> assembly-level claim in this folder is therefore unrecheckable until the
> harness is rebuilt**, and previously you only found that out after following a
> dead path. The spec below is complete enough to rebuild it from; that is now its
> only purpose. If it gets rebuilt, **land it in `tools/`** — the reason it was
> lost is that it never was.

`ildump.ps1` (spec, for rebuilding): takes `-DllPath -TypeName -MethodName`;
`-MethodName ".ctor"` redirects to calling `GetConstructors`. Usage:

```powershell
powershell -File ildump.ps1 `
  -DllPath "C:\Program Files (x86)\Renesas Electronics\CS+\CC\Plugins\CodePart\RL78G13\PortRL78G13.dll" `
  -TypeName "RenesasElectronics.MicomTool.CodeGenerator.MacroCtrl.PortItem" `
  -MethodName "GetExtendTag"
```

Dependency resolution uses a filename → path lookup table built once up front (via `Get-ChildItem -Recurse`
scanning all 2494 DLLs under `CS+\CC`), attached to `AppDomain.AssemblyResolve`.
Pure reading + reflection — no business-logic method was ever executed, and the CS+ main process was never touched.
