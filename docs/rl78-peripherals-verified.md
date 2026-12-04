# Every peripheral, not just the ADC

5 of 13 peripherals on R5F104AA generated a driver that writes registers
and compiled to an `.abs`.

`Driver writes registers` ignores every driver a bare project already generates,
so a peripheral cannot pass on the strength of CGC's or WDT's output -- which is
exactly what the first version of this table did, crediting five peripherals with
`r_cg_cgc.c`.

| Peripheral | Put in use by | Driver writes registers | Builds |
|---|---|---|---|
| CGC | `(on by default)` | yes (`r_cg_cgc.c#R_CGC_Create`) | yes |
| PORT | not found by this script | no | yes |
| INTC | not found by this script | no | yes |
| Serial | not found by this script | no | no (no artifact) |
| ADC | `AD_convertion` = `used` | yes (`r_cg_adc.c#R_ADC_Create`) | yes |
| TAU | not found by this script | no | yes |
| WDT | `(on by default)` | yes (`r_cg_wdt.c#R_WDT_Create`) | yes |
| RTC | `AlarmEn` = `enable` | no | yes |
| IT | not found by this script | no | yes |
| PCLBUZ | not found by this script | no | yes |
| DTC | `DTCD0.DTCChannel` = `true` | yes (`r_cg_dtc.c#R_DTC_Create`) | yes |
| ELC | `ELSELR0.OPERATION` = `used` | yes (`r_cg_elc.c#R_ELC_Create`) | yes |
| LVD | `Operation` = `used` | ~~no~~ **yes, once a mode is pressed** (`r_cg_lvd.c#R_LVD_Create`, 4 writes) | yes |

~~**LVD's `no` is the column being wrong, not the peripheral**~~ -- see below.
🔴 **The `no` was the configuration being half done, not the column being
wrong** (settled 2026-08-17 on the full matrix). Read the rest of the "no"s as
"this script could not switch it on", which is a statement about the script.

## The settings are a form, not a string table

This is the finding the rest of the page follows from, and it was reached by
asking the engine rather than by guessing harder.

The macro object holding a peripheral's settings is a **WinForms UserControl**.
Each setting is a real combo box, check box or radio button; `GetSetting` pushes
the stored values into those controls and `SaveSetting` reads them back out.

That is the whole mechanism behind rule 1.2d. A value the engine "cannot
represent" is one that matches no item in the control, so it is dropped and the
previous selection survives -- silently, because nothing was ever asked a
question it could answer.

Read out of the live engine on RL78/G14:

    IT       chkINTIT   [CheckBox]    checked=true   "Detection of interval signal (INTIT)"
             cmbScale   [ComboBox]    selected="us"  accepts: "ms", "us", "ns"
             txtValue   [TextBox]     value="100"
             rdoUnused  [RadioButton] checked=true
             rdoUsed    [RadioButton] checked=false

    PCLBUZ   rdoPclEnable   [RadioButton] checked=false  "Used"
             rdoPclDisable  [RadioButton] checked=true   "Unused"
             comboxClock    [ComboBox] accepts: "16000 (fMAIN/2)", "8000 (fMAIN/2^2)",
                            "4000 (fMAIN/2^3)", "2000 (fMAIN/2^4)", "15.625 (fMAIN/2^11)", ...

    RTC      rdoUnused  [RadioButton] checked=true
             rdoUsed    [RadioButton] checked=false
             chkAlarmEn [CheckBox]    checked=true  "Use alarm detection function"

    PORT     182 controls -- rdbUnused / rdbIn / rdbOut, chkPU, chkTTL, chkNch, per pin

`IT.Operation` is that pair of radio buttons. No spelling of "on" was ever going
to be accepted, because nothing there takes a string: seven were tried and the
engine kept `disable` every time. The same measured shape covers PORT, PCLBUZ
and RTC.

RTC also explains its own row. `AlarmEn` was accepted and stored -- and
`rdoUnused` is still the checked radio, so the peripheral is not in use and the
empty driver is correct. What was set simply was not the switch.

Listing the permitted values is therefore possible, and the combo box dumps
above are that list. Setting one through the control is not, yet: checking the
radio directly and saving throws

    System.ArgumentException: an item with the same key has already been added

from inside `SaveSetting`. That is where this stops -- unfinished, not
concluded.

## LVD is not a failure

`rdoEnable` is already checked, and `R_LVD_Create` is still empty apart from its
user-init call. That looks like the worst case in rule 1.2d -- accepted, stored,
ignored -- and it is not.

On RL78 the voltage detector in reset mode is configured by an **option byte**,
not by a runtime register, so there is nothing for `Create` to write. Measured,
building the bare project and the LVD project and comparing:

    bare   image bytes c0..c3 = FF FF EF 04   link options: none set
    LVD    image bytes c0..c3 = FF FF F8 04   link options: FF FF F8 04

The configuration went where it belongs. A check that looks only for register
writes cannot see it, which makes the `no` in the table a limitation of the
column rather than of the peripheral.

> ⚠️ **True of reset mode only — and reset mode is the default, which is why it
> looked like the whole story** (corrected 2026-08-16). LVD has three modes, and
> `rdoEnable` alone leaves it in the first:
>
> | mode | `R_LVD_Create` |
> |---|---|
> | `rdoRstOnly` (default) | 0 writes — the option byte above |
> | `rdoIntOnly` | 4 writes |
> | `rdoRstInt` | 4 writes |
>
> So the empty `Create` was **half a configuration**, not a peripheral that has
> nothing to configure. The option-byte measurement stands; what does not is the
> sentence it was used to support. On F12 and L12 the same modes are spelled
> `rdoSetResetMode` / `rdoSetInterruptMode` / `rdoSetResetAndInterruptMode`, with
> the switch named `rdoLvdUsed`.
>
> The tell was there all along: the generated file already carried
> `R_LVD_InterruptMode_Start` writing `LVIIF` and `LVIMK`. A peripheral with
> "nothing for `Create` to write" does not ship an interrupt-mode starter.
>
> ✅ **Measured on all fourteen families, 2026-08-17.** Adding the mode press to
> the matrix harness moved **14 of 14 LVD cells** from `driver: no` to
> `driver: yes`, with no other change in the run — and no other cell moved in
> either direction across all 165. The matrix headline went from `sw 137 / drv
> 123` to **`sw 137 / drv 137`**: that 14-cell gap *was* LVD, and it was the last
> one. See [rl78-peripherals-matrix.md](rl78-peripherals-matrix.md).

## Serial and TAU: enabling a module is coarser than using one

Serial fails to link on its own, with the same error that enabling all thirteen
produced:

    E0562142: Interrupt table address "0x1e" of ".vect30" has multiple definition

The module owns three macros -- IICA0, SAU0 and SAU1 -- and enabling it turns on
every function of all of them, so the generated code carries handlers for UART0,
CSI00 and IIC00 at once:

    #pragma interrupt r_uart0_interrupt_send(vect=INTST0)
    #pragma interrupt r_csi00_interrupt(vect=INTCSI00)
    #pragma interrupt r_iic00_interrupt(vect=INTIIC00)

Those are one vector on RL78, multiplexed by the channel's mode. It is a
configuration no person would choose in the GUI, and the toolchain is right to
refuse it. TAU has the same shape with five macros.

So this is a limit of enabling a whole module, not a defect in the linker or in
the generated code.

## What this leaves

Carried end to end by the settings route -- configured, generated, driver writes
registers, compiles: CGC, WDT, ADC, DTC, ELC. LVD too, by the option-byte route.

The rest are blocked on one thing, not six: putting a peripheral in use through a
control that holds no string. **That is now solved**, and the write-up is in
[rl78-peripherals-controls.md](rl78-peripherals-controls.md) -- checking the
control directly carries PORT, INTC, RTC, IT and PCLBUZ end to end as well.

~~Across both routes, ten of thirteen peripherals on an RL78/G14 can be switched
on with no GUI and compile: CGC, WDT, ADC, DTC, ELC, PORT, INTC, RTC, IT,
PCLBUZ. LVD makes eleven if the option byte counts, which it should. TAU and
Serial remain unresolved.~~

> ✅ **All thirteen, and not only on a G14** (2026-08-17). TAU and Serial were
> resolved once the control walk stopped matching stock WinForms type names —
> Renesas ships `ImageCombo`, so `cmbChnlFun` and `cmbChannel` were invisible
> rather than absent. LVD no longer needs the option-byte caveat either: press a
> mode and `R_LVD_Create` writes registers.
>
> The current number is **137 of 137 family/peripheral pairs across all fourteen
> families** — switched on headlessly, driver writes registers, compiles. See
> [rl78-peripherals-matrix.md](rl78-peripherals-matrix.md). This page is the
> single-part groundwork that got there; read it for the mechanism, not for the
> score.
