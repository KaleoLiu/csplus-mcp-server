# The PU4 mystery — resolved

**Conclusion: for a pull-up to take effect, that pin's `Operation` must be
`input`.** ~~`Pull_up = used` together with `Operation = unused` is a
contradictory pair, and the 2023 generator does not emit it.~~

> 🔴 **The struck half is too strong, and row 3 of this document's own table
> disproves it** (corrected 2026-08-17). In row 3, P40 stays at
> `Pull_up=used` / `Operation=unused` — and its bit **is** emitted:
> `PU4 = _01_PUn0_PULLUP_ON | _02_PUn1_PULLUP_ON;`. So that pair is not
> unconditionally suppressed. "Reading it" below has this right — *the output is
> decided per port* — and the blanket sentence was left standing at the top anyway.
>
> The practical rule (set `Operation = input`) is unaffected and is the part worth
> carrying. What is wrong is the audit direction: **someone checking generated
> code cannot conclude that a pin left at `Operation=unused` never gets a
> pull-up** — on the G13 fixture that pin is TOOL0, the on-chip debug pin.

~~This is a measured conclusion, not an inference.~~ **The five-row table is
measured; the conclusion drawn from it is a reading.** This document says so
itself further down — *"Only one reading makes sense of that"* and *"No mechanism
is claimed"* — so the header was claiming a grade of evidence the body withdraws.
Carry it as one consistent reading of five data points, not as a rule proven for
other ports or other peripherals. The earlier
[`dead-ends/pu4-mystery-template-investigation.md`](dead-ends/pu4-mystery-template-investigation.md)
took the static-decompilation route and decided "the hypothesis is refuted" —
its method was sound but its conclusion was wrong. This document replaces
reading with experiment.

---

## What the mystery was

`fixtures/sample-project/r_cg_port.c`, generated in 2015 by CG V2.03.01.03,
contains this line:

```c
PU4 = _01_PUn0_PULLUP_ON;
```

Regenerating with the currently installed 2023 device library (V2.05.07.02),
the line **disappears**. The setting really is in the project file:
`PortP4.P40.Pull_up = used` — but the same pin has
`PortP4.P40.Operation = unused`. Of 290 PORT settings, that is the only one
that differs.

P40 is TOOL0, the on-chip debug pin, so the first suspicion was that the new
version treats debug pins specially.

---

## The experiment

Each row copies the fixture, changes a setting, generates with
`csplus_generate_code`, and reads `r_cg_port.c`. Every run was confirmed to
have a header date of `2026/8/5` (i.e. it really did regenerate) and to list
`r_cg_port.c` in `changedBeyondHeader`.

| # | P40 `Pull_up` | P40 `Operation` | Other pins on the port | `PU4` generated |
|---|---|---|---|---|
| 1 | used | unused | none | **(none)** |
| 2 | used | **input** | none | `PU4 = _01_PUn0_PULLUP_ON;` |
| 3 | used | unused | P41 `input` + `Pull_up=used` | `PU4 = _01_PUn0_PULLUP_ON \| _02_PUn1_PULLUP_ON;` |
| 4 | used | unused | P42 `output` | **(none)** |
| 5 | **unused** | unused | P42 `output` | `PU4 = _00_PUn0_PULLUP_OFF;` |

---

## Reading it

**Row 2 is the practical answer.** Change P40's `Operation` from `unused` to
`input` and the line comes back, with the right bit (`PUn0` = bit 0 = P40).

**Rows 4 and 5 are the counter-intuitive part**: `Pull_up=used` emits nothing,
while `Pull_up=unused` emits an explicit `PULLUP_OFF`. Only one reading makes
sense of that — the engine treats "pull this up, but do not use the pin" as a
**contradiction**, and rather than emit a value it cannot guarantee is correct,
it emits no line at all. `Pull_up=unused` is not contradictory, so it is emitted
normally as off.

**Row 3 shows the output is decided per port**: only P41 was changed, yet P40's
bit appeared with it. Once the port has any **input** pin, the `PU4` statement
exists, and every pin on that port with `Pull_up=used` contributes its bit —
including the P40 that was suppressed before.

In row 4 the other pin is `output`, and `PU4` does not appear. RL78 pull-ups
only mean anything on input pins, which is consistent.

> **No mechanism is claimed.** The above is the consistent reading of five data
> points, not a rule confirmed from the code. Mixed cases — several pins with
> different `Operation` combinations — were not exhausted.

---

## Why the 2015 version had it

That line in the fixture was written by the 2015 generator. Same settings, old
version emits it, new version does not — ~~the new version added this
contradiction check. That is not a defect; it got stricter.~~

> ⚠️ **Nothing tests that, and it cannot currently be tested here** (flagged
> 2026-08-17). The 2015 engine was never run, and per the template investigation
> **no comparable 2015 engine DLL survives on this machine**. So "the new version
> added a check" cannot be distinguished from "the device data or the setting
> semantics changed between the two" — and the template document's own unresolved
> gate, `pbpull`, comes from per-device `DIR_PORT` data rather than from engine
> logic, which is the second of those two.
>
> There is also a route confound: every row of the experiment ran **headless on
> the 2023 library**, so *version* and *route* both differ from the fixture.
>
> ✅ **Route is now eliminated (2026-08-17) — and it needed no human click.** A
> GUI-made RL78/G14 project on this machine already carried GUI-generated PORT
> output from the 2023 library. Copied it, regenerated **headlessly with nothing
> changed**, and diffed:
>
>     G14: GUI (2023) vs headless (2023), same project, same settings
>     IDENTICAL outside the header.
>     PU writes  GUI:      ["PU4 = _00_PUn0_PULLUP_OFF;"]
>     PU writes  headless: ["PU4 = _00_PUn0_PULLUP_OFF;"]
>
> So **the headless bootstrap does not suppress PORT output**. That was the
> hypothesis worth worrying about, and it is now the unlikely one.
>
> ⚠️ **Version, however, is unanswerable on this machine** — and the unchecked
> "control experiment" would never have settled it. Only the 2023 library is
> installed; no comparable 2015 engine DLL survives. A GUI click separates
> *route*, which is what was just done programmatically. Nothing available here
> separates *version*, so **"the 2023 generator added this check" remains
> untested and should not be repeated as the reason.**
>
> **Why it is worth saying:** "it got stricter, nothing to do" is the comfortable
> reading of a negative result, and it is a reflex this project has already paid
> for — six peripheral-matrix cells were filed as Renesas generator defects and
> every one turned out to be ours. The next line that vanishes when an old project
> is regenerated deserves tracing, not this explanation.

---

## The rule for users

**To get a pull-up, set that pin's `Operation` to `input`.**

```
csplus_set_peripheral_config
  PORT.PortP4.P40.Operation = input
  PORT.PortP4.P40.Pull_up   = used
```

Setting only `Pull_up` without `Operation` leaves the setting **in the project
file but absent from the code**, and nothing anywhere warns you. It is the same
class of problem as the "value silently substituted" case that
`csplus_set_peripheral_config`'s engine verification catches, but more hidden:
here the value is not changed at all, it just has no effect.

> 🔴 **On an RL78/G14 it is worse than "absent": the code carries the opposite
> value, stated explicitly** (measured 2026-08-17 on the GUI-made G14 project).
> Setting `PORT.PortP4.P40.Pull_up = used` with `Operation = unused`:
>
> | | says |
> |---|---|
> | `.mtpj` after the write | `<setting name="Pull_up" value="used" />` |
> | generated `r_cg_port.c` | `PU4 = _00_PUn0_PULLUP_OFF;` |
>
> The write **round-tripped successfully** — `csplus_set_peripheral_config`
> reported `ok`, and the value really is stored — and generation reported
> `changedBeyondHeader: null`, meaning it produced no change at all.
>
> So the project file says pull-up **on** and the firmware says pull-up **off**,
> with nothing in between reporting a disagreement. On the G13 fixture the line
> merely vanished, and an absent line is at least visible in a diff. **An explicit
> `_00_PUn0_PULLUP_OFF` looks like a decision somebody made.** This is the §1.2d
> failure mode at its worst, and the round-trip check cannot catch it — the engine
> really did keep the value.
>
> Same rule, more reason to follow it: **set `Operation` to `input`.**

---

## Where the earlier investigation went wrong

`dead-ends/pu4-mystery-template-investigation.md` decompiled the IL of
`PortRL78G13.dll`, found the branch specific to P40, saw it testing
`rdbOut.Checked` (`Operation == Output`), and concluded from that the "skips
unused" hypothesis did not hold.

The IL was read correctly, but it was not the only decision point — ~~the logic
that actually determines whether the line is emitted is elsewhere.~~ Reading an
engine backed by a GUI control statically makes it easy to find a branch that
looks relevant and is not the deciding one.

> ⚠️ **"Elsewhere" names no location and cites no evidence — the decisive gate is
> still unidentified** (flagged 2026-08-17). Which means the title of this
> document overstates it: the *rule* is settled, the *mechanism* is not.
>
> And there is an inconsistency left unreconciled. The decompiled `GetExtendTag`
> predicts **row 5 exactly** (`Pull_up` unchecked → an explicit
> `_00_PUn0_PULLUP_OFF`, which is what row 5 shows), but predicts an ON string for
> **rows 1 and 4**, which emit nothing at all. The same IL is accurate for one row
> and wrong for two, and no explanation is offered for the difference. That gap is
> where the real gate is, and it is the thing to pull on next — not a reason to
> read the file as closed.

**Lesson: when the engine can be run, an experiment beats reading a
decompilation.** ⚠️ *But an experiment that gives a consistent reading is not the
same as a mechanism, and this document has been titled as if it were.*
