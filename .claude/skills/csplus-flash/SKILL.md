---
name: csplus-flash
description: >-
  Program, verify, erase or patch RL78 flash with rfp-cli, and read or check the option bytes. Load this before any csplus_flash_* call or csplus_option_bytes. It carries the reasons flashing goes wrong silently here: rfp-cli matches only the device FAMILY so the wrong image programs cleanly onto the wrong part, RL78 cannot be read back at all, writes only succeed into blank blocks, and a debug download writes more than the .mot so a later verify is expected to fail.
---

**Before a programming run that has to succeed**: check `csplus_flash_info` with
`flashOptions: true`. An access window narrower than the flash makes writes
outside it fail, and the security flags can forbid programming outright.

⚠️ Use `-ocdbg=85` when enabling on-chip debug. **Never `0x84`** — it does not
erase on an ID mismatch, which locks the chip permanently.

---

## 1.9 rfp-cli's device name is not the part number

`-device` wants the **family** (`RL78`, `RL78/G16`, `RX100`, …), not `R5F100LE`.
RL78/G13 has no entry of its own; always use `RL78`. Emulator names are `e1` /
`e2` / `e2l` / `e20`. `-list-tools` requires `-device`, and `-list-interfaces`
requires `-tool` on top of that.

**Which means nothing stops you flashing the wrong image.** Programming an R5F100LE `.mot` into a different 64 KB RL78 part is **accepted
outright** — both are `RL78`, both are 64 KB, and rfp-cli has no grounds to
object. The device checksum went from `8D3B` to `72E1`, exit code 0, not one
word of warning.

Comparing part numbers is on you. `csplus_flash_program` reports the
`Connected to <part number>` line, and that is the only cross-check available
on this path.

**A CS+ debug download writes something different from the `.mot`.**

| How it was programmed | device checksum | verify against the `.mot` |
|---|---|---|
| `rfp-cli -program <.mot>` | `8D3B` | MATCHED |
| download from a CS+ debug session | `FDAC` | **MISMATCH** (`E1000010`) |

CS+ writes an extra debug monitor. So a verify after debugging **is expected to
fail** — that one is not a broken board. To verify, reprogram with
`csplus_flash_program` first.

> 🔴 **Do not read this as "ignore verify failures after debugging"** (corrected
> 2026-08-17; it used to say a verify after debugging *always* fails, from **one**
> observation).
>
> "A mismatch is expected here" and "a mismatch here means nothing" are different
> claims, and only the first is measured. The failures a real fault produces —
> wrong image, partial write, a failing block — look **identical** to the monitor
> mismatch from the outside: the same `E1000010`, the same "checksums differ".
>
> So the instruction is the second half of the paragraph, not the first:
> **reprogram, then verify.** A mismatch that survives a fresh
> `csplus_flash_program` is a real fault and has nothing to do with the debug
> monitor. Never close out a verify failure on the strength of "there was a debug
> session earlier" — that is a rule that tells you to discard a negative result,
> which is how a bad board ships.

### 1.9b On RL78, rfp-cli cannot read back, and cannot write option bytes

The `-read` / `-read-bin` / `-read-view` / `-flashoption` row in `-h` is
tempting. On RL78 **most of it does not exist**, and it fails cleanly — which is
a good thing, not a silently wrong value:

| What you want | What actually happens |
|---|---|
| `-rv 0xF1000 64` to read data flash | `[Error] This device does not support Read memory` |
| `-read <file>` to dump the whole flash | Same, refused |
| `-fo` to write an option byte | **Not possible.** On this part `-lfo` lists only two: `-fo aw` (Access Window) and `-fo flags` (Security Flags) |

So:

- **Do not expect to read data flash without opening CS+.** The RL78
  programming interface does not support reading out at all. Verification is
  `-verify` (compare against a file) or a checksum — never a read-back
  comparison. To see memory contents, open a debug session and use
  `csplus_read_memory`.
- **Option bytes are not flash options.** They live at `0xC0–0xC3` in the image
  and come from the linker (the two sources in §1.7). `csplus_option_bytes`
  reading the `.mot` and the `.mtpj` is the right path; there is no shortcut
  that asks the chip.

### 1.9c But small writes do work, and the limit is not "bits only go 1→0"

`-write32` / `-writebit` are blocked by the same `does not support Read memory`
— they need a read-modify-write. **Two other combinations do work:**

```
-data <address> <hex> -program -noerase     write arbitrary bytes, no image file needed
-erase -range <start>,<end>                 erase only the given blocks
```

Measured, and verified by reading back from a debug session because rfp-cli
cannot read:

```
-data 0xF1F00 A5A55A5A -program -noerase
   0xF1F00 → A5 A5 5A 5A      0xF1F20 → FF (untouched)   0xF1000 record intact
-erase -range 0xF1C00,0xF1FFF
   0xF1F00 → FF               0xF1000 → still intact     ← really only that block
```

⚠️ **The real constraint is stricter than "bits only go 1→0", and better for
it: rfp-cli programmes a whole block at a time, so writing into a block that
already holds something is refused by the device:**

```
[Error] E1000011: A write error occurred in the device. (Command: 40, Response: 1C)
```

Measured: 4 bytes into a freshly erased block → success; another 4 bytes
elsewhere in the same block → refused. ~~**One byte or four makes no difference;
blank or not is the only thing that matters.**~~

> ⚠️ **Only the 4-byte case was run** (corrected 2026-08-17). "One byte or four
> makes no difference" is the block-granularity *explanation* restated as if it
> were a second measurement — plausible, probably right, never tested.
>
> The size half does not matter much. **The dangerous reading is treating the
> sentence as licence to skip the blank check for a small write**: plan a one-byte
> patch into an occupied block and you get `E1000011` partway through a procedure
> that has already erased flash. `csplus_flash_patch` checks blankness itself —
> let it, rather than reasoning about size.

So it can fill blank flash, or erase a whole block and rewrite it. It **cannot
modify in place**. That also means it **cannot append a record next to an
existing one** — which is exactly what the device's own PFDL code does, and why
incremental data-flash updates still have to come from the application itself.

Packaged as `csplus_flash_patch`. It asks the device for its memory layout
before computing block boundaries (guessing erases a KB too much), requires
`allowCodeFlash: true` for code flash, and **says outright that it cannot
verify** — to confirm, open a debug session and read with `csplus_read_memory`.

The only things `-rfo` can answer are the security flags and the access window,
now folded into `csplus_flash_info` under `flashOptions: true`:

```
securityFlags: "none"   accessWindow: 0x00000000 – 0x0000FFFF
```

Worth a glance before a programming run that has to succeed: if the access
window is smaller than the flash, writes outside it fail, and the security flags
can forbid programming outright.

**The emulator is exclusive**: while a debug session is open, `rfp-cli` gets
`[Error] E3000202: The specified tool is already in use.` The resource is
released immediately after `csplus_debug_stop` — five alternating debug/flash
rounds all passed, with no process left behind.
