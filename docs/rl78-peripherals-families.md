# Switching peripherals on across the RL78 families

64 of 66 family/peripheral pairs were put in use with no GUI,
generated a driver whose `R_*_Create` writes registers, and compiled to an `.abs`.
12 more are peripherals the family does not carry, and 6 could not be enabled at all.

No hardware was involved. Every row is create, generate, build -- no emulator,
no debug session, no flash.

> ⚠️ **Read *"not on this family"* below as "the Code Generator offers no module
> for this part"** (corrected 2026-08-17). That is what was measured — the
> harness asks CS+ which modules the part carries — and it is **not** the same as
> the silicon lacking the peripheral. The tell is in the table itself: two stems
> of the same family disagree about what they carry.
>
> Getting absence wrong is the wrong direction to be wrong in, and the harness's
> own comment says so: **a failure gets investigated, a "not applicable" gets
> skipped forever.** Check the datasheet before believing a part has no such
> peripheral.

| Family | Part | Peripheral | Switched on by | Driver | Builds |
|---|---|---|---|---|---|
| RL78/G13 | `R5F1006A` | ADC | `AD_convertion = used` | yes | yes |
| RL78/G13 | `R5F1006A` | IT | `IT.rdoUsed` | yes | yes |
| RL78/G13 | `R5F1006A` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/G13 | `R5F1006A` | PCLBUZ | *not on this family* | -- | -- |
| RL78/G13 | `R5F1006A` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/G13 | `R5F1006A` | INTC | `INTP.chkINTPEna` | yes | yes |
| RL78/G13 (second stem) | `R5F1016A` | ADC | `AD_convertion = used` | yes | yes |
| RL78/G13 (second stem) | `R5F1016A` | IT | `IT.rdoUsed` | yes | yes |
| RL78/G13 (second stem) | `R5F1016A` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/G13 (second stem) | `R5F1016A` | PCLBUZ | *not on this family* | -- | -- |
| RL78/G13 (second stem) | `R5F1016A` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/G13 (second stem) | `R5F1016A` | INTC | `INTP.chkINTPEna` | yes | yes |
| RL78/G12 | `R5F10266` | ADC | `AD_convertion = used` | yes | yes |
| RL78/G12 | `R5F10266` | IT | `IT.rdoUsed` | yes | yes |
| RL78/G12 | `R5F10266` | RTC | *not on this family* | -- | -- |
| RL78/G12 | `R5F10266` | PCLBUZ | `PCLBUZ0.rdoPclEnable` | yes | yes |
| RL78/G12 | `R5F10266` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/G12 | `R5F10266` | INTC | `INTP.chkINTPEna` | yes | yes |
| RL78/G12 (second stem) | `R5F10366` | ADC | `AD_convertion = used` | yes | yes |
| RL78/G12 (second stem) | `R5F10366` | IT | `IT.rdoUsed` | yes | yes |
| RL78/G12 (second stem) | `R5F10366` | RTC | *not on this family* | -- | -- |
| RL78/G12 (second stem) | `R5F10366` | PCLBUZ | `PCLBUZ0.rdoPclEnable` | yes | yes |
| RL78/G12 (second stem) | `R5F10366` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/G12 (second stem) | `R5F10366` | INTC | `INTP.chkINTPEna` | yes | yes |
| RL78/G14 | `R5F104AA` | ADC | `AD_convertion = used` | yes | yes |
| RL78/G14 | `R5F104AA` | IT | `IT.rdoUsed` | yes | yes |
| RL78/G14 | `R5F104AA` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/G14 | `R5F104AA` | PCLBUZ | `PCLBUZ0.rdoPclEnable` | yes | yes |
| RL78/G14 | `R5F104AA` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/G14 | `R5F104AA` | INTC | `INTP.chkINTPEna` | yes | yes |
| RL78/I1A | `R5F1076C` | ADC | `AD_convertion = used` | yes | yes |
| RL78/I1A | `R5F1076C` | IT | `IT.rdoUsed` | yes | yes |
| RL78/I1A | `R5F1076C` | RTC | `RTC.rdoUsed` | yes | no -- `r_cg_rtc.h:83: error E0520020: Identifier "rtc_hour_system_t" is undefined` |
| RL78/I1A | `R5F1076C` | PCLBUZ | *not on this family* | -- | -- |
| RL78/I1A | `R5F1076C` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/I1A | `R5F1076C` | INTC | `INTP.chkINTPEna` | yes | yes |
| RL78/F12 | `R5F10968` | ADC | `ADC_USED = true + ADC_UNUSE = false` | yes | yes |
| RL78/F12 | `R5F10968` | IT | `IT.rdoUsed` | yes | yes |
| RL78/F12 | `R5F10968` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/F12 | `R5F10968` | PCLBUZ | `PCLBUZ0.rdoPclEnable` | yes | yes |
| RL78/F12 | `R5F10968` | PORT | `PORT.rdoOut` | yes | yes |
| RL78/F12 | `R5F10968` | INTC | `INTP.chkINTPEnabel` | yes | yes |
| RL78/F13 | `R5F10A6A` | ADC | `ADC_USED = true + ADC_UNUSED = false` | yes | yes |
| RL78/F13 | `R5F10A6A` | IT | *not on this family* | -- | -- |
| RL78/F13 | `R5F10A6A` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/F13 | `R5F10A6A` | PCLBUZ | *not on this family* | -- | -- |
| RL78/F13 | `R5F10A6A` | PORT | **enable timed out** | -- | -- |
| RL78/F13 | `R5F10A6A` | INTC | `INTP.chkReqINTEna` | yes | yes |
| RL78/F13 (second stem) | `R5F10BAC` | ADC | `ADC_USED = true + ADC_UNUSED = false` | yes | yes |
| RL78/F13 (second stem) | `R5F10BAC` | IT | *not on this family* | -- | -- |
| RL78/F13 (second stem) | `R5F10BAC` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/F13 (second stem) | `R5F10BAC` | PCLBUZ | *not on this family* | -- | -- |
| RL78/F13 (second stem) | `R5F10BAC` | PORT | **enable timed out** | -- | -- |
| RL78/F13 (second stem) | `R5F10BAC` | INTC | **enable timed out** | -- | -- |
| RL78/G1A | `R5F10E8A` | ADC | `ADC_USED = true + ADC_UNUSE = false` | yes | yes |
| RL78/G1A | `R5F10E8A` | IT | `IT.rdoUsed` | yes | yes |
| RL78/G1A | `R5F10E8A` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/G1A | `R5F10E8A` | PCLBUZ | `PCLBUZ0.rdoPclEnable` | yes | yes |
| RL78/G1A | `R5F10E8A` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/G1A | `R5F10E8A` | INTC | `INTP.chkINTPEna` | yes | yes |
| RL78/F14 | `R5F10PAD` | ADC | `ADC_USED = true + ADC_UNUSED = false` | yes | yes |
| RL78/F14 | `R5F10PAD` | IT | *not on this family* | -- | -- |
| RL78/F14 | `R5F10PAD` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/F14 | `R5F10PAD` | PCLBUZ | *not on this family* | -- | -- |
| RL78/F14 | `R5F10PAD` | PORT | **enable timed out** | -- | -- |
| RL78/F14 | `R5F10PAD` | INTC | **enable timed out** | -- | -- |
| RL78/L12 | `R5F10RB8` | ADC | `ADC_USED = true + ADC_UNUSE = false` | yes | yes |
| RL78/L12 | `R5F10RB8` | IT | `IT.rdoUsed` | yes | yes |
| RL78/L12 | `R5F10RB8` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/L12 | `R5F10RB8` | PCLBUZ | `PCLBUZ.rdoPclEnable` | yes | yes |
| RL78/L12 | `R5F10RB8` | PORT | `PORT.rdoOut` | yes | yes |
| RL78/L12 | `R5F10RB8` | INTC | `INTP.chkINTPEnabel` | yes | yes |
| RL78/F15 | `R5F113PG` | ADC | `ADC_USED = true + ADC_UNUSED = false` | yes | yes |
| RL78/F15 | `R5F113PG` | IT | *not on this family* | -- | -- |
| RL78/F15 | `R5F113PG` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/F15 | `R5F113PG` | PCLBUZ | `PCLBUZ0.rdoPclEnable` | yes | yes |
| RL78/F15 | `R5F113PG` | PORT | **enable timed out** | -- | -- |
| RL78/F15 | `R5F113PG` | INTC | `INTP.chkReqINTEna` | yes | no -- `r_cg_intc.c:162: error E0520247: Function "R_INTC2_Start" has already been defined` |
| RL78/G13A | `R5F140FK` | ADC | `AD_convertion = used` | yes | yes |
| RL78/G13A | `R5F140FK` | IT | `IT.rdoUsed` | yes | yes |
| RL78/G13A | `R5F140FK` | RTC | `RTC.rdoUsed` | yes | yes |
| RL78/G13A | `R5F140FK` | PCLBUZ | `PCLBUZ0.rdoPclEnable` | yes | yes |
| RL78/G13A | `R5F140FK` | PORT | `PORT.rdbOut` | yes | yes |
| RL78/G13A | `R5F140FK` | INTC | `INTP.chkINTPEna` | yes | yes |

## The switch is named differently on every family, and matching on the label is what carries it

    G14   PORT rdbOut    INTC chkINTPEna
    F12   PORT rdoOut    INTC chkINTPEnabel      <- Renesas's own misspelling
    F13   PORT rdoOut    INTC chkReqINTEna
    L12   PORT rdoOut    INTC chkINTPEnabel      and the macro is PCLBUZ, not PCLBUZ0

Four spellings across fourteen families, ~~and every one was found by matching the
control's **Text** ("Used", "Out") rather than its name. Name-based matching
would have failed outright on more than half of these.~~

> 🔴 **Inverted for the very peripheral this list is about** (corrected
> 2026-08-17). The four spellings above are **control names** — `chkINTPEna`,
> `chkINTPEnabel`, `chkReqINTEna` — and naming them is what carried INTC. Label
> matching is what *failed* there: the labels are not distinctive, which is why
> the harness ended up listing three alternative names rather than one string.
>
> The "more than half" figure has no count behind it. What is true, and worth
> keeping, is narrower: **prefer item text where it identifies the control
> uniquely, and fall back to names where it does not** — DAC is the clearest case
> in the other direction, carrying two identical `Used`/`Unused` pairs (its own
> and the ANO0 pin's), where matching by label presses the wrong one.

The ADC is the peripheral that needs no control at all, and it is also the one
whose setting differs most: `AD_convertion = used` on G13, G12, G14, G13A and
I1A; the mutually exclusive pair `ADC_USED` + `ADC_UNUSED` on F13, F14, F15;
and the same pair spelled `ADC_UNUSE`, without the D, on F12, G1A and L12.
Both halves have to be written in one call -- setting only the half that the
engine accepts leaves the peripheral off, which is what made an earlier version
of this table report seven families as unable to configure their ADC.

## ~~Three faults are CS+'s, and they are worth naming~~ — all three were ours

> 🔴 **Everything in this section has since been disproved** (2026-08-16/17).
> It is kept because the mistake is the useful part: three negative results were
> each explained by a story about the vendor's tool, and not one of the three
> stories was ever tested. The corrections are stated inline below.
>
> The same shape has now appeared five times — DMAC, these three, the six
> F-series cells, and LVD. In every case a plausible account of *why the tool
> could not do it* stood in for the measurement that would have shown it could.

**`csplus_enable_peripheral` times out on PORT across the F families.** Four
F-series parts, four timeouts, all at the 180 s script limit:

    R5F10A6A (F13)  R5F10BAC (F13 2nd)  R5F10PAD (F14)  R5F113PG (F15)

PORT passes on every G and L part measured, so it is not PORT being hard, and
the same enable on the same part takes about fifty seconds for its neighbours.
INTC times out on two of the four and passes on the other two, so it does not
follow the same rule -- saying earlier that it did was over-generalising from
two cases.

> ✅ **Corrected by `c57d920`.** The timeout was the harness enabling *and*
> generating inside one CS+ session. Split apart, the enable with
> `generate: false` takes 7 s and a standalone generate takes 9 s; PORT on the
> F13 that hung now takes 14 s. Nothing about the F families was involved.

**RL78/I1A generates an RTC driver that cannot compile.**

    r_cg_rtc.h:83: error E0520020: Identifier "rtc_hour_system_t" is undefined

The generated header references a type nothing defines. The source is worse
still: eight `_XX_RTC_*` macros used in live code paths appear in no header the
project has.

> ✅ **Contradicted by the full matrix.** `RTC.rdoUsed[0] = true` on an
> `R5F1076C` writes registers and compiles
> ([rl78-peripherals-matrix.md](rl78-peripherals-matrix.md)). The broken build
> came from generating with the configuration incomplete, the same root as the
> six F-series cells below.

**RL78/F15 generates an INTC driver that defines a function twice.**

    r_cg_intc.c:162: error E0520247: Function "R_INTC2_Start" has already been defined

> ✅ **This was one of the six cells the matrix later retracted**, named there
> explicitly: *"They were ours."* INTC on F15 is switched by a named control
> rather than the first unchecked box, and it compiles.

~~All three are the toolchain's, not the MCP's~~ — **none of the three was.**
What is still true is the last half of the sentence, and it is the half that
mattered: all three were silent until the build ran, which is the whole reason
"the driver writes registers" and "the project compiles" have to be checked
separately. That check is what eventually disproved all three.

## What this does not cover

Six peripherals per family, chosen because their switch had been identified on a
G14. Families carry others -- DMAC on G13, G12, I1A, G1A and L12; DAC, COMP and
ELC on F14 and F15; LCD on L12; PGA on I1A -- and none of those were touched.
~~TAU and Serial are still unresolved everywhere: their macros expose no input
controls, and enabling the whole module puts UART0, CSI00 and IIC00 on one
interrupt vector.~~

> 🔴 **Both were resolved, and "no input controls" was a property of the search**
> (corrected 2026-08-17). The control walk matched stock WinForms type names, and
> Renesas ships `ImageCombo` — so TAU's `cmbChnlFun` and Serial's `cmbChannel`
> were invisible, not absent. **TAU and Serial are switched on and generating on
> all fourteen families** ([rl78-peripherals-matrix.md](rl78-peripherals-matrix.md)).
>
> The vector clash was real and is also solved: it came from enabling a whole
> module, which turns on every function of all its macros at once. Selecting a
> single channel mode narrows generation to that one — measured going from
> sixteen interrupt vectors to one, with a clean link.
>
> The same stale sentence sat in
> [rl78-peripherals-verified.md](rl78-peripherals-verified.md) and is corrected there too.

