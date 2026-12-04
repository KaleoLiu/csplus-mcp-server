# What resolution is each family's ADC, and what does CS+ offer?

Two independent sources, kept in separate columns on purpose.

`ADC.Resolution = "12bit"` was measured twice with opposite outcomes -- **silently
accepted on an RL78/G13**, the `.mtpj` then saying 12-bit while the generated code
configured the converter for 10-bit; and **refused outright on an RL78/G14**. Both
were written down as engine behaviour, neither recorded which part it was, and the
other twelve families were never asked.

They are not two theories about the engine. **They are two parts** -- and, as the
table below shows, neither of them has a 12-bit converter at all, while one family
in this matrix does.

## The silicon (from Renesas datasheets, 2026-08-17)

| Family | Part | Resolution | Channels | Document |
|---|---|---|---|---|
| RL78/G13 | `R5F1006A` | 8 / 10 | 6 | R01DS0131EJ0380 Rev.3.80 |
| RL78/G13 (second stem) | `R5F1016A` | 8 / 10 | 6 | R01DS0131EJ0380 Rev.3.80 |
| RL78/G12 | `R5F10266` | 8 / 10 | 11 | R01DS0193EJ0250 Rev.2.50 |
| RL78/G12 (second stem) | `R5F10366` | 8 / 10 | 11 | R01DS0193EJ0250 Rev.2.50 |
| RL78/G14 | `R5F104AA` | 8 / 10 | 8 | R01DS0053EJ0370 Rev.3.70 |
| RL78/I1A | `R5F1076C` | 8 / 10 | 6 | R01DS0171EJ0330 Rev.3.30 |
| RL78/F12 | `R5F10968` | 8 / 10 | 4 | R01DS0462EJ0120 Rev.1.20 |
| RL78/F13 | `R5F10A6A` | 8 / 10 | 4 | R01DS0460EJ0230 Rev.2.30 |
| RL78/F13 (second stem) | `R5F10BAC` | 8 / 10 | 12 † | R01DS0460EJ0230 Rev.2.30 |
| **RL78/G1A** | **`R5F10E8A`** | **8 / 12** | **13** | R01DS0151EJ0230 Rev.2.30 |
| RL78/F14 | `R5F10PAD` | 8 / 10 | 12 | R01DS0460EJ0230 Rev.2.30 |
| RL78/L12 | `R5F10RB8` | 8 / 10 | 4 | R01DS0157EJ0223 Rev.2.23 |
| RL78/F15 | `R5F113PG` | 8 / 10 | 31 ‡ | R01DS0461EJ0110 Rev.1.10 |
| RL78/G13A | `R5F140FK` | 8 / 10 | 10 | R01DS0376EJ0110 Rev.1.10 |

Resolution is a software choice on every one of them -- an RL78 selects it with a
bit in `ADM2` -- so "selectable" is not what distinguishes these parts. **Which two
values that bit chooses between is.**

† The 10 VDD channels are stated for the `R5F10BA` 30-pin column; the two EVDD
channels (`ANI24`, `ANI25`) come from the pinout rather than from a printed total.
‡ Keyed to the series `R5F113P`, not to `R5F113PG`; the verbatim "31" appears only
in a sibling's block diagram. Derived as 24 VDD + 7 EVDD and checked against the
other four pin counts in the same document, which all match their block diagrams.

### The datasheets contradict themselves, so they are not the arbiter

Found in three of the four documents, reported rather than reconciled:

* **RL78/L12** -- the summary page says "10-bit resolution", Table 1-2 in the same
  document says "8/10-bit".
* **RL78/F14 and F15** -- the block diagrams label the block "10-bit ADC" /
  "10-bit SAR" while the features page says "8/10-bit resolution".
* **RL78/G12** -- feature table and DC characteristics say 8/10-bit; the 20-pin
  block diagram says "10-bit A/D converter".

The consistent reading is a 10-bit SAR core with an 8-bit truncated mode, with
accuracy specified only at 10 bits. What matters here is the shape of it: **the
vendor's own document holds two answers, so it cannot settle what the engine will
accept.** The engine's item list is a third source, not a tie-breaker for the other
two -- which is why the column below is left empty until it is measured rather than
filled in from this table.

## What CS+ offers — measured 2026-08-17, all fourteen parts

`tools/device-survey/control-items.mjs` read every ADC control from the engine on
all fourteen. The prediction, registered **before** the run:

> G1A's resolution control should offer **12bit and not 10bit**; the other thirteen
> should offer 8bit and 10bit. The generated macro on G1A should read
> `_.._AD_RESOLUTION_12BIT`.

**Both halves hold, 14 of 14.** The engine reads the device file per part.

| Family | Part | Resolution controls the engine offers | Datasheet | Agree |
|---|---|---|---|---|
| RL78/G13 | `R5F1006A` | `rdo8bits` "8 bits" · `rdo10bits` "10 bits" | 8 / 10 | ✅ |
| RL78/G13 (second stem) | `R5F1016A` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/G12 | `R5F10266` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/G12 (second stem) | `R5F10366` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/G14 | `R5F104AA` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/I1A | `R5F1076C` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/F12 | `R5F10968` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/F13 | `R5F10A6A` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/F13 (second stem) | `R5F10BAC` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| **RL78/G1A** | **`R5F10E8A`** | **`rdo8bits` "8 bits" · `rdo12bits` "12 bits"** — no 10-bit option at all | **8 / 12** | ✅ |
| RL78/F14 | `R5F10PAD` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/L12 | `R5F10RB8` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/F15 | `R5F113PG` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |
| RL78/G13A | `R5F140FK` | `rdo8bits` · `rdo10bits` | 8 / 10 | ✅ |

The generated header on G1A, read after generating:

```c
/* AD resolution selection (ADTYP) */
#define _00_AD_RESOLUTION_12BIT         (0x00U) /* 12 bits */
#define _01_AD_RESOLUTION_8BIT          (0x01U) /* 8 bits */
```

Against the same two lines on a G14, this is the whole finding in four lines:
**same register, same bit, same two values — and `0x00` means 10 bits on one part
and 12 bits on the other.** The macro *name* is what changes.

### So `Resolution` was never a string setting. It is a radio button.

This is what both earlier measurements were half-seeing, and neither could have
found by trying more spellings:

* **Refused on RL78/G14** — correct. The control is a **radio pair**, and that
  part's radios are `rdo8bits` / `rdo10bits`. There is no 12-bit anything to
  select, so no string was ever going to work.
* **"Accepted" on RL78/G13** — nothing was accepted. The string went into the
  `.mtpj` because a project file will hold any string; **no control matched it**,
  so generation used the radio state, which was still 10 bits. That is exactly the
  mechanism in `rl78-peripherals-verified.md` — the settings are a WinForms form,
  `GetSetting` pushes values into controls, and a value matching no item is
  dropped in silence.

Neither observation was ever about "12bit" being legal or illegal. **The question
"does this device accept 12bit" had no answer because it was the wrong question**;
the answerable one is "what does this control offer", and it takes one call to
`csplus_peripheral_controls`.

### ⚠️ On G1A the project-file key does not mean what it says

Measured in the same run, and it is a sharper trap than the index rule in
CLAUDE.md §1.2d:

| | G1A control (live form) | G1A setting key in the `.mtpj` | G1A generated macro |
|---|---|---|---|
| `ADTYP = 0x00` | `rdo12bits` — "12 bits" | **`ADC_RESOLUTION_10BIT`** | `_00_AD_RESOLUTION_12BIT` |
| `ADTYP = 0x01` | `rdo8bits` — "8 bits" | `ADC_RESOLUTION_8BIT` | `_01_AD_RESOLUTION_8BIT` |

**The key named `10BIT` is the 12-bit selection.** An index at least looks like it
needs translating; a name looks like it does not. Read `ADC_RESOLUTION_10BIT=true`
in a G1A project file and the natural conclusion — "this is set to 10-bit" — is
wrong, and the part has no 10-bit mode to be set to.

**Press the control, do not write the key**: `csplus_set_peripheral_control` by
label ("12 bits"), never `csplus_set_peripheral_config` by key name.

### G1A's ADC differs in its switch, too

The matrix switches ADC on with `AD_convertion = used` on G13/G14 — and on G1A
with `ADC_USED = true + ADC_UNUSE = false`. While measuring the above I used the
G13 spelling on a G1A out of habit; it returned `ok: false`, which is the tool
being right. **That is this document's own warning happening to its author, on
the same afternoon it was written** — which is the argument for reading the
controls rather than remembering the names.

On an RL78/G14 the generated header defines

```c
#define _00_AD_RESOLUTION_10BIT  (0x00U)
#define _01_AD_RESOLUTION_8BIT   (0x01U)
```

and the datasheet says the choice is bit 0 of `ADM2`. **The macro values are the
register bit's values** -- the list is not an abstraction over the hardware, it is
the hardware. A third value has nowhere to go on a part whose bit selects between
8 and 10, which is exactly what the two contradictory `"12bit"` measurements were
each seeing one half of.

✅ **Confirmed on G1A above**: the same bit, the same `0x00`, and the macro reads
`_00_AD_RESOLUTION_12BIT`. One register bit, two meanings, decided by the part.

## RL78/G1A is the family to distrust a carried-over value on

Third time it has been the odd one out in this matrix:

| | G1A | every other family |
|---|---|---|
| DMAC switch | `DMA_MODULE_USED` | `Operation` (5) or `MODULE_USED` (2) |
| TAU channel-function control | `imgcmbChnlFun` | `cmbChnlFun` (10 of 14) |
| ADC resolution | 8 / **12** | 8 / 10 |

Nothing in this is a coincidence worth explaining -- G1A is simply a different
design point. The operational conclusion is narrower and stronger than any story
about why: **a value copied from another family is more likely to be wrong on G1A
than anywhere else in this table**, and per CLAUDE.md 1.2d an index copied there
will be accepted, round-trip cleanly, build, and mean something else.
