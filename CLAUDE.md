# CS+ MCP Server — development rules

An MCP server that lets Claude Code drive Renesas **CS+ for CC / RL78**.

- Ground truth: [docs/CS+-capabilities.md](docs/CS+-capabilities.md) — the authority on what CS+ actually does
- Official documentation: `docs/chm/`, extracted from the CS+ CHM files (3990 files, 37 MB).
  **Not in this repository** — it is licensed Renesas material and stays on the machine.
  See [docs/README.md](docs/README.md) for how to produce it.

## The field knowledge lives in skills

This file is injected into every session, so it holds only what must be known
**before doing anything**. The measurements you need while actually working are
in four skills, loaded on demand:

| Skill | Load it when | Sections it holds |
|---|---|---|
| `csplus-debug-hardware` | opening a debug session, breakpoints, reading variables and registers, stepping, watching a running target | §1.6 – §1.8 |
| `csplus-flash` | programming, verifying, erasing or patching with `rfp-cli`; option bytes | §1.9 – §1.9c |
| `csplus-codegen` | generating code, enabling a peripheral, editing `<SETTING>` | §1.2b, §1.2c, the output-mode evidence, the peripheral loop |
| `csplus-add-tool` | adding an MCP tool or changing a script body | §3 |

**Section numbers were carried over unchanged**, so a reference below (including
in the §5 trap table) to `§1.7e` or `§1.6②e` resolves to the same number inside
the corresponding skill.

---

## 0. Irreversible actions

Each of these either ends the working session on the spot or damages something
permanently, and every one is reachable from a task that looks harmless. The
detail is in the skills — these lines are here because whoever triggers them
will usually not have loaded the skill.

| | |
|---|---|
| ☠️ **Never hard-kill anything holding a debug session** | One `taskkill /F` equals one physical USB replug. `csplus_cleanup` asks CS+ to leave cleanly over the socket first |
| ☠️ **A command timeout, or a residual `CubeSuite+.exe`, wedges the E2 Lite** | **No software recovery is known** — a non-elevated USB re-enumerate does not work; elevated `pnputil`, `devcon` and hub port-power cycling are untried. **Treat it as unrecoverable**: without physical access to the board, a wedge ends the session. Never use `run` with `waitForBreak` to ask whether some code gets executed |
| ☠️ **`-ocdbg=85`, never `0x84`** | `0x84` does not erase flash on an ID mismatch, which locks the chip **permanently** |
| ⚠️ **`Generate()` does not fail when the engine has no device loaded** | The output compiles, links, flashes, and is wrong on silicon. Generation must pass the safety gate first — see `csplus-codegen` |
| ⚠️ **`run` is a reset, not a continue** | To carry on from where the target stopped, use `csplus_debug_control` with `continue`. Using `run` as a continue yields N independent runs from zero: every value plausible, every meaning wrong |
| ⚠️ **`Overwrite` mode destroys user code even inside the markers** | See §1.2 |
| ⚠️ **`fixtures/` is read-only** | Copy to the scratchpad to experiment. Nothing in the code enforces this |

---

## 1. Hard rules

### 1.1 CS+ always exits 0

Build failure, illegal option, script error — `ExitCode` is `0` every time.

**Never decide success from the exit code.** Two legitimate sources:

- Through a `/ps` script: trust only the `{"ok": ...}` payload the script emits itself
- Through a CLI build: parse stdout **and** check that the artifact (`.abs` / `.mot`) exists

**The one exception** (measured 2026-08-04): when the command line itself is
rejected, CS+ crashes in a native destructor during shutdown and returns
`0xC0000005` **through a pipe**. The known trigger is `/bb <nonexistent build mode>`.

This does not change the rule above — **the error message is printed to stdout in
full before the crash**, so parse it as usual. A non-zero exit is extra
information only: annotate it with `describeAbnormalExit()`, never treat it as
the verdict, and never discard stdout because of it.

(The same situation returns 0 when redirected to a file; only a pipe sees the
crash. Test exit codes with Node's `spawn` — PowerShell 5.1 misreports them for
native programs.)

### 1.1b Always force `/lang en-US`

CS+ console output follows the display language, and the parser matches English
markers (`Build ended(Error:N, Warning:M)`). Under a Japanese UI, **a successful
build is reported as a failure**.

Worse, the mojibake is unrecoverable: CS+ encodes output in the console code
page, so on a cp950 machine Japanese katakana is replaced by `?` at the source.
`cs-cli.ts` appends `/lang en-US` unconditionally.

### 1.2 Do not touch Code Generator output

`r_cg_*.c`, `r_cg_*.h`, `r_systeminit.c` and `r_main.c` are all generated.

**Measured** (2026-08-04, pressing "generate code" on a real project in Merge mode):

```
all 12 generated files rewritten (including .h headers and r_main.c)
strings planted inside the markers    12/12 survived
strings planted outside the markers    0/12 survived
```

So the only place you may write is between these:

```c
/* Start user code for <section>. Do not edit comment generated here */
        // ← only this survives
/* End user code. Do not edit comment generated here */
```

**But that rule depends on the project's output mode** (`Merge` / `Overwrite` /
no output). Under `Overwrite`, **not even the marked region survives** — that is
measured, not inferred. `csplus_list_user_code_regions` and
`csplus_check_generated_code` read the mode and change their advice accordingly,
so **call them before touching any generated file**. The per-mode measurements
are in the `csplus-codegen` skill.

When you need a substantial amount of new code, **add your own `.c` and register
it with `csplus_modify_project_files`** rather than pushing it into generated
output. A `.c` that is not registered in the project is never compiled.

> **2026-08-04 update: generation can now be triggered headlessly.**
> The earlier conclusion — that CS+'s Python environment has no entry point for
> it — was wrong. The entry point was always there; in console mode
> `CodePartManager.Load()` returns on its first line (`if (CuiMode) return;`),
> so `DeviceTC.LoadDevices()` never ran and the whole initialisation chain was
> broken. Supply that one step and a `/ps` script generates completely. The
> method and the **mandatory safety gate** are in
> [docs/codegen-trigger-conclusion.md](docs/codegen-trigger-conclusion.md), packaged as `csplus_generate_code`.
>
> This does not change the protection rule above: generation still rewrites the
> generated files, and user code still only survives between the markers. What
> changed is who can press the button.

### 1.2d The engine says nothing when it rejects a value

Write a value the engine cannot represent and it **silently substitutes one it
can**. Measured on an **RL78/G13**: `ADC.Resolution = "12bit"` was accepted, the
`.mtpj` said 12-bit, the generated code configured the converter for 10-bit, the
build succeeded, and nothing anywhere reported it.

⚠️ **The same write is refused outright on an RL78/G14** (`csplus-codegen`, "A
rejected value is sometimes the tool being right"). A refusal is usually the
engine being right — do not work around it.

✅ **Settled 2026-08-17 by reading the control on all fourteen families
([docs/rl78-adc-resolution.md](docs/rl78-adc-resolution.md)): `Resolution` is not
a string setting at all. It is a radio pair**, and what the two radios say is a
property of the silicon:

| | 13 of 14 families | **RL78/G1A** (`R5F10E8A`) |
|---|---|---|
| controls | `rdo8bits` · `rdo10bits` | `rdo8bits` · **`rdo12bits`** — no 10-bit at all |
| macro for `ADTYP=0x00` | `_00_AD_RESOLUTION_10BIT` | **`_00_AD_RESOLUTION_12BIT`** |

So the G14 refusal was correct (no 12-bit radio exists there), and nothing was
ever "accepted" on the G13 — the string went into the `.mtpj`, **matched no
control**, and generation used the radio, which was still 10-bit. Same register
bit, same `0x00`, different meaning per part.

⚠️ **And on G1A the project-file key lies**: `ADC_RESOLUTION_10BIT` *is* the
12-bit selection. An index looks like it needs translating; a name does not.
**Press the control by its label with `csplus_set_peripheral_control`; do not
write the key.**

Which is why the question to ask is never "does this device take 12bit" but
**"what does this control offer"**: read the items with
`csplus_peripheral_controls` and set them by text. `tools/device-survey/control-items.mjs`
does that across all fourteen families.

The way to verify is to make the engine round-trip (`GetSetting` to load →
`SaveSetting` to write back → `Save()`): it writes the normalised, real state
back to the file, and a diff shows the truth. No static schema is needed and it
holds for any device. `csplus_set_peripheral_config` does this by default
(`verify: false` turns it off).

Some settings are **paired**: `ADC.SelectedChannel` on its own is rejected and
must be set together with `ADC.SelectedChannelAttach`. ⚠️ **Unconfirmed** — this
is the only place either name appears in the whole repository, and no run
recorded it. Treat it as a hypothesis until re-measured; what does work for a
channel is reading its items with `csplus_peripheral_controls` and setting them
by text.

**Worse than a rejection: a value that is kept and means something else.** A
setting whose control is a list stores a *position* in that list, and the list
differs by part. `DTC.DTCD0.Source = "26"` is "Timer RG compare match B" on an
R5F104AA and "Timer RD compare match A0" on an R5F104PL, because that part
offers eleven more sources. Copying the number between projects is accepted,
round-trips cleanly, builds, and selects the wrong trigger. The round-trip check
cannot catch this — the engine really did keep the value.

So **never carry an index between devices**. Read the items with
`csplus_peripheral_controls` and set them by their text with
`csplus_set_peripheral_control`, which is also the only way to reach settings
that have no plain entry in the project file at all — a channel's mode on Serial
or TAU, a trigger source, an interrupt priority.

(This stays here rather than moving into a skill because, like the rules above,
it is a silently wrong answer — and someone changing one setting value does not
necessarily think of themselves as doing code generation.)

### 1.2e This server ships to customers — nothing firmware-specific lives in it

A customer's project name, paths, variable names or decode tables must not
appear anywhere here. Firmware-specific work is **configuration**, supplied at
run time and kept beside the firmware it describes.
`tools/live-dashboard` is the worked example: the server knows only the shape of
a watch file, and the watch file lives in the firmware's own repository.

Measurement provenance in comments stays — with neutral names ("the reference
RL78 project"). Keep the evidence, drop the identity.

⚠️ **Removing it from the working tree is not enough.** Git keeps every old
version: one sweep cleaned 40 references out of the files and the name still sat
in 11 commits' contents, 8 commit messages and a branch name. That took
`git filter-repo --replace-text --replace-message` over the whole history, a
branch rename, and deleting the pre-rewrite backup.

`tests/contracts/ships-to-customers.test.ts` enforces the two shapes this
actually arrives in — an absolute path into a home directory, and a real watch
file committed beside the example. It cannot check for a *name*, because writing
one into a denylist would put it back.

### 1.3 Scripts inside CS+ are IronPython **2.7**

`sys.version == "2.7.11"`, `sys.platform == "cli"`. Unrelated to the system's
Python 3.12, and it shares no packages with it.

- `print` is a statement: `print("x")` is fine, but `print("a", b)` prints a tuple
- `except Exception, e:` is valid syntax, and so is `except ... as e`
- The standard library is available (`json`, `ctypes`, `email`, …), and `import System` reaches .NET

⚠️ **No tool here can check any of this.** Every line of IronPython lives
inside TypeScript template literals, and `tsc`, biome and vitest are all blind to
them. A syntax error surfaces at run time — as a timeout, see §0.

(This used to say "all 1,048 lines". The count went stale — `src/scripts/` alone
is now ~1,700 lines across six files, and there is more embedded in
`src/core/daemon.ts`, `src/core/script-runner.ts` and at least one tool. The
number was never the load-bearing part: **nothing type-checks any of it**, and
that has not changed.)

### 1.4 Console output is not UTF-8

CS+ and CC-RL emit in the Windows OEM code page (cp950 on this machine). Always
go through `ProcessRunner`, which decodes with `iconv-lite`. **Never** call
`chunk.toString()` directly.

### 1.5 stdout belongs to MCP, not to you

All logging goes through `logger`, which writes to stderr. Any `console.log`
corrupts the JSON-RPC stream.

---

## 2. Architecture

```
src/
  index.ts                entry point
  config/                 config loading and auto-detection (CS+ / CC-RL / rfp-cli paths)
  server/                 MCP server and automatic tool registration
  core/
    script-runner.ts      ★ the core: assemble an IronPython script → run via /ps → extract JSON
  utils/                  logger / process-runner / path-resolver
  tools/<category>/       one file per tool
tests/                    vitest
fixtures/sample-project/  RL78/G13 sample project (verified buildable)
```

### Execution model

| Channel | Used for | Cost |
|---|---|---|
| One-shot `/ps` script | project queries, builds, reading and writing settings | ~5–8 s each (CS+ startup and project load included) |
| Long-lived daemon + 61246 socket | debug sessions | ~8 s once, then milliseconds |

---

### Current tools (48)

| Category | Tools |
|---|---|
| project | `csplus_project_info` `csplus_cleanup` `csplus_list_project_files` `csplus_modify_project_files` **`csplus_create_project`** **`csplus_list_devices`** |
| build | `csplus_build` `csplus_clean` `csplus_get_build_options` `csplus_check_syntax` `csplus_export_compile_commands` |
| config | `csplus_get_build_settings` `csplus_modify_build_settings` `csplus_change_build_mode` |
| codegen | `csplus_generate_code` `csplus_enable_peripheral` `csplus_peripheral_settings` `csplus_set_peripheral_config` `csplus_list_user_code_regions` `csplus_check_generated_code` **`csplus_peripheral_controls`** **`csplus_set_peripheral_control`** |
| flash | `csplus_detect_tools` `csplus_flash_info` `csplus_flash_program` `csplus_flash_verify` `csplus_flash_erase` **`csplus_flash_patch`** |
| debug | `csplus_debug_start` `csplus_debug_stop` `csplus_debug_status` `csplus_debug_control` `csplus_read_memory` `csplus_write_memory` `csplus_read_register` **`csplus_write_register`** `csplus_breakpoint` `csplus_evaluate_expression` `csplus_timer_measure` `csplus_observe` **`csplus_backtrace`** **`csplus_disassemble`** **`csplus_action_log`** **`csplus_list_sfr`** |
| analysis | `csplus_map_analysis` `csplus_explain_error` **`csplus_option_bytes`** **`csplus_call_graph`** |

This table is the **single source of truth** for the tool list (machine-compared
2026-08-17 against the 48 `name: "csplus_*"` literals under `src/tools/`,
identical in both directions). README and INSTALL have each drifted to 35 in the
past — and this parenthetical itself said 46 for two tools' worth of drift, so
re-run the count rather than trusting the sentence.

**Test fixtures**: `fixtures/sample-project/` (RL78/G13 R5F100LE, with Code
Generator output). **Fixtures are read-only** — copy to the scratchpad to
experiment, never edit in place.

---

## 3. Writing a new tool

See the **`csplus-add-tool`** skill: where the file goes, the
`definition` / `createHandler` contract, the rules a script body must follow, and
the two structural constraints that fail silently (the registry scans one level
only; `dist/` must be cleaned first).

---

## 4. Commands

```bash
npm run typecheck     # tsc --noEmit (note: does NOT cover tests/)
npm run build         # clean + tsc + copy src/data into dist
npm test              # vitest run
npm run check         # biome
npm run check:fix     # biome --write
npm run data:messages # rebuild the message catalogue from docs/chm (only after a CS+ upgrade)
```

Everything under `tests/` is a pure unit test: **980 tests in 61 files, about 14
seconds** (measured 2026-10-29), and it **never starts CS+ or touches
hardware** — a daemon-restart line in the output comes from a mock, not from a
real CS+. `tests/contracts/tool-contracts.test.ts` needs `dist/`, so a fresh
clone must run `npm run build` first (`prepare` does it automatically on
`npm install`).

---

## 5. Common traps

This table is the way into the skills — the symptom is here, the detail is there.

| Symptom | Cause |
|---|---|
| Script produced no payload | IronPython syntax error (usually Python 3 syntax by mistake), or the project failed to load |
| Build "succeeded" but there is no `.abs` | You looked at the exit code. See §1.1 |
| Paths or project names are mojibake | Output did not go through `ProcessRunner`'s code-page decoding |
| Two extra warnings on every build | CC-RL trial-period `W0511186` / `W0561018`; filter them |
| Enormous build output on an old project | The compiler-version migration `Difference information about project` block; fold it |
| A residual CS+ process is holding the project | ⚠️ **Do not just `taskkill /F`** — that takes the emulator down with it. Use `csplus_cleanup`, which asks CS+ to leave cleanly first. See §0 |
| `csplus_cleanup` reports `exitedCleanly: []` and force-kills a healthy CS+ | The 61246 socket serves **one client**. A second connection is accepted and then never answered, so the clean-shutdown request times out and looks like "no CS+ there". Whatever holds the socket is the only thing that can close that session cleanly. See `csplus-debug-hardware` §1.6②e-3 |
| `hh.exe -decompile` fails silently | `-NoNewWindow` was passed; it needs its own window station |
| Edited a `.c` and the build did not change | **That file is not registered in the project.** Being in the folder is not the same as being compiled — check with `csplus_list_project_files` |
| A tool does not appear after being added or renamed | `dist/` was not cleaned. The registry scans `dist/tools/<category>/*.js`, **one level only**. See `csplus-add-tool` |
| The target halts on its own, with no breakpoint set | Breakpoints AND action events both survive across sessions, and they are **two separate lists** — `csplus_breakpoint clear` does not reach the events. Clear both at session start. See `csplus-debug-hardware` §1.6②d-2 |
| The **product** misbehaves — buttons dead, display sluggish — but nothing halts | Same cause, worse disguise: a leftover action event on a **hot** address costs an internal halt on every hit. Measured on `scan_keys`; clearing it fixed the buttons. Suspect the event before the firmware. See `csplus-debug-hardware` §1.6②d-2 |
| `csplus_flash_info` says `E3000105: The device is not responding` | **Not the same as `E3000204`.** The emulator is fine — it reports its firmware first — and the *chip* is not answering, usually left in OCD state by a session cut off at the USB. Replugging does nothing; **power-cycle the board**. "It has power" ≠ "it was reset". See `csplus-debug-hardware` §1.6②e-4 |
| `csplus_observe` returns all `null` | **Check `AccessMemory-PermitToStopAndRead` in the `.mtpj` first** — it ships `No`, and that alone is what refuses reads during execution. Set it `Yes` and `mode: "running"` works on an E2 Lite: 16 expressions at 1 Hz, zero halting. See `csplus-debug-hardware` §1.7bb-3, which corrects §1.7bb |
| Wanting to watch a running target at 1 Hz without disturbing it | Possible on an E2 Lite, and it is not the `-RRM` link option that does it. One project setting, ~12 ms per expression, no halt. §1.7bb-3 |
| A read during execution fails with `E1203129 Real-time RAM monitoring failed` | **Not the same as `E1212294`.** Reading is permitted; the mechanism failed and the retry succeeded — so **retry before concluding**. ⚠️ Seen **once**: "usually clears by itself" is one event, not a rate, and "permanent if the CPU enters HALT/STOP" is from the manual (HALT/STOP cannot be monitored at all), never tested against this error. Renesas documents no remedy. See `csplus-debug-hardware` §1.7bb-4 |
| Emulator wedged after a hardware script (`E3000204`) | **The script was killed early and `session.stop()` never ran.** PowerShell's `Select-Object -First N` truncates the pipeline and terminates the upstream process — measured twice. Filter with `-Last N` or `Select-String`, **never `-First`**; the same applies to `TaskStop` |
| Emulator wedged after Claude Code or the MCP client was closed, crashed or killed mid-session | **libuv hard-killed CS+.** On Windows every child Node spawns without `detached` goes into a job object with kill-on-close, so when the server process dies CS+ dies with it -- by `TerminateJobObject`, which never disconnects the debug tool. Only a graceful client disconnect (stdin closed) runs `stop()`. End sessions with `csplus_debug_stop` before closing the client. See `src/index.ts` |
| Emulator wedged after `csplus_debug_stop` | `TerminateDebugSession` failed and the failure was swallowed. It now reports `debugToolDisconnected: false` and tells you to replug. See `csplus-debug-hardware` §1.6②e |
| Build `FAILED` with 0 errors and 0 warnings | Already up to date, so no artifact was produced. Judge from file timestamps, not from `csplus_build`. See `csplus-debug-hardware` §1.7e |
| A whole set of globals reads back as `0` | Usually that build does not execute that code at all (a minimal or bisect project). Read its `main` first. See `csplus-debug-hardware` §1.7e |
| Wanting to "list all symbols without parsing the map" | `project.GetFunctionList` / `GetVariableList` **always return 0 entries** headless — the data comes from Program Analyzer, which registers no tool in console mode. Use `csplus_call_graph` / `csplus_map_analysis`. See [docs/dynamic-analysis-feasibility.md](docs/dynamic-analysis-feasibility.md) §5 |
| `csplus_debug_start` times out | Usually a residual `CubeSuite+` is holding the emulator. Run `Get-Process` first. A timeout wedges the E2 Lite until it is replugged |
| A debug tool answers "needs the CS+ Integration Service socket" | **That is a working session, not a broken one.** The Integration Service is an **optional** CS+ component and can be absent (on such an install `server` is not defined). The session then runs on the daemon's script channel, which needs only `debugger`, and all 48 tools work on it. Two things are thinner: a variable's **type** is unreachable (size and value are fine), and `csplus_timer_measure` offers only the run-break timer, via `debugger.XTime()` (reads 0 ns on the Simulator). Probe with `tools/probe/integration-service.py` |
| A headless session changed a file in someone's project folder | `<project>.User.mtud` — CS+ rewrites it, and that is also where breakpoints and action events persist. The `.mtpj` is **not** touched, even when the session switches the debug tool. Back the `.User.mtud` up before opening a session on a project that is not yours |
| `csplus_detect_tools` reads the serial but nothing connects | The emulator is stuck in session state. Only `csplus_flash_info` tells them apart (it returns `E3000204`). See `csplus-debug-hardware` §1.7e |
| A peripheral was enabled, the files exist, the build is clean — and no register is written | Enabling is not the same as being in use. `R_ADC_Create()` stays empty while `ADC.AD_convertion` is `"unused"`; set it to `"used"` and the initialisation appears. Read the generated `R_*_Create`, not the file list. See `csplus-codegen` |
| Generation reports "all 12 files rewritten" | That is **normal** and does not mean anything changed. Look at `changedBeyondHeader` |
| A setting is refused no matter how it is spelled | It is not a string. A peripheral's settings are a **WinForms form** — that one is a radio button, a check box or a list. Read what it accepts with `csplus_peripheral_controls` and set it with `csplus_set_peripheral_control` |
| A peripheral appears to have no settings at all | Almost certainly the search, not the peripheral. Renesas ships its own control classes (`ImageCombo`, `_78K0RIntPRCombo`, `CheckedListBox`, `DateTimePicker`); matching stock WinForms type names finds none of them. This is what made Serial and TAU look unconfigurable for a week |
| A trigger source or channel mode is set from a number and comes out wrong | An index is not a value — the list differs by part. See §1.2d |
| DMAC generates an `R_DMAC0_Create` with an **empty body**, and everything else looks fine | The switch is spelled differently per part — `Operation` / `MODULE_USED` / `DMA_MODULE_USED` — and an unknown key is **ignored, not refused**: the project saves, generates and compiles. `csplus_enable_peripheral` now tries each and reports which one the part took. See [docs/rl78-dmac.md](docs/rl78-dmac.md) |
| A peripheral's settings look unchanged after a write that plainly worked | "The count went up" is not what "the write landed" means. An I1A's Serial is a UART, not an SAU: setting a channel generated a driver full of register writes while the settings count stayed put. Compare the **values**, not how many there are |
| The generated `.c` will not compile against the generated `.h` | An inconsistent configuration, silently produced: `_00_CGC_RTC_CLK_FSUB` is emitted while the header defines only `_NO` and `_FIL`, because the RTC/IT clock defaults to fSUB with the oscillator left stopped. **Always build after generating** — "writes registers" and "compiles" are separate claims. See `csplus-codegen` |

> **`fixtures/sample-project/main.c` is a live example**: it is in the folder,
> but the `.mtpj` does not register it. Editing it to produce a compile error for
> parser testing does nothing — edit `r_main.c` instead. Two independent proofs:
> the 17 files listed by `project.File.Information()` do not include it, and the
> build has never produced a `main.obj`.
