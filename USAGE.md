# Using this server safely

Read the first table before you attach hardware. Everything in it is reachable
from a task that looks harmless, and three of the rows destroy something you
cannot get back.

The rest of this file is a symptom index: find what you are seeing on the left,
and it tells you what is actually happening and which skill has the detail.

---

## Irreversible actions

| | |
|---|---|
| ☠️ **Never hard-kill anything holding a debug session** | One `taskkill /F` equals one physical USB replug. `csplus_cleanup` asks CS+ to leave cleanly over the socket first |
| ☠️ **A command timeout, or a residual `CubeSuite+.exe`, wedges the E2 Lite** | Once wedged there is **no software recovery** — only a physical replug. So never use `run` with `waitForBreak` to ask whether some code gets executed |
| ☠️ **`-ocdbg=85`, never `0x84`** | `0x84` does not erase flash on an ID mismatch, which locks the chip **permanently** |
| ⚠️ **`Generate()` does not fail when the engine has no device loaded** | The output compiles, links, flashes, and is wrong on silicon. Generation must pass the safety gate first — see the `csplus-codegen` skill |
| ⚠️ **`run` is a reset, not a continue** | To carry on from where the target stopped, use `csplus_debug_control` with `continue`. Using `run` as a continue yields N independent runs from zero: every value plausible, every meaning wrong |
| ⚠️ **`Overwrite` mode destroys user code even inside the markers** | Call `csplus_list_user_code_regions` before touching any generated file |

A wedged E2 Lite is worth stating plainly: `csplus_detect_tools` still reports
its serial number in that state, so it looks healthy and is not. Only
`csplus_flash_info` actually connects, and `E3000204` is the answer that means
the cable has to be unplugged and reconnected by hand.

---

## The detail lives in three skills

⚠️ **They have to be installed once before anything can load them.** Claude Code
reads `<project>/.claude/skills/` and `~/.claude/skills/`, and the copy inside
`node_modules` is neither — so from your project:

```bash
npx csplus-install-skills
```

They then load on demand rather than sitting in context, so nothing here has to
be memorised:

| Skill | Load it before |
|---|---|
| `csplus-debug-hardware` | opening a debug session, breakpoints, reading variables, registers and SFRs, stepping, watching a running target |
| `csplus-flash` | programming, verifying, erasing or patching with `rfp-cli`; option bytes |
| `csplus-codegen` | generating code, enabling a peripheral, editing a peripheral setting |

Section numbers in the table below (`§1.7bb-3`, `§1.6②e-4`) refer to headings
inside those skills.

---

## Two things that will surprise you

**CS+ always exits 0.** Build failed, command line rejected, script blew up — the
exit code is `0` every time. Every tool here decides success by parsing output
and checking that the artifact actually appeared, and you should too if you ever
drive CS+ another way.

**Reading variables while the target runs is off by default**, and the error
blames the hardware. `E1710090 / [direct cause] User program is running
(E1212294)` reads like a statement about what an E1/E2/E2 Lite can do. It is
not — it is one project setting:

```
DebuggerProperty-OptionalProperty-AccessMemory-PermitToStopAndRead   No -> Yes
```

In the CS+ property panel: **Access memory while running → Access by stopping
execution**. With it on, `csplus_observe` reads a running target with no halting
at all. With it off, every sample stops the target for about 0.7 s, so watching
a machine at 1 Hz leaves it frozen most of the time and the firmware visibly
misbehaves.

---

## Symptom index

| Symptom | What is actually happening |
|---|---|
| Build "succeeded" but there is no `.abs` | You looked at the exit code. Judge from parsed output and the artifact |
| Build `FAILED` with 0 errors and 0 warnings | Already up to date, so nothing was produced. Judge from file timestamps, not from `csplus_build`. `csplus-debug-hardware` §1.7e |
| Two extra warnings on every build | CC-RL trial-period `W0511186` / `W0561018` |
| Enormous build output on an old project | The compiler-version migration `Difference information about project` block |
| Edited a `.c` and the build did not change | **That file is not registered in the project.** Being in the folder is not the same as being compiled — check with `csplus_list_project_files` |
| Paths or project names come back as mojibake | CS+ emits in the OEM code page, not UTF-8 |
| A residual CS+ process is holding the project | ⚠️ **Do not `taskkill /F`** — that takes the emulator down with it. Use `csplus_cleanup`, which asks CS+ to leave cleanly first |
| `csplus_cleanup` reports `exitedCleanly: []` and force-kills a healthy CS+ | The CS+ socket serves **one client**. A second connection is accepted and then never answered, so the clean-shutdown request times out and looks like "no CS+ there". Whatever holds the socket is the only thing that can close that session cleanly. `csplus-debug-hardware` §1.6②e-3 |
| `csplus_debug_start` times out | Usually a residual `CubeSuite+` is holding the emulator. A timeout wedges the E2 Lite until it is replugged |
| Emulator wedged after `csplus_debug_stop` | `TerminateDebugSession` failed. The tool reports `debugToolDisconnected: false` and tells you to replug. `csplus-debug-hardware` §1.6②e |
| `csplus_detect_tools` reads the serial but nothing connects | The emulator is stuck in session state. Only `csplus_flash_info` tells them apart. `csplus-debug-hardware` §1.7e |
| `csplus_flash_info` says `E3000105: The device is not responding` | **Not the same as `E3000204`.** The emulator is fine — it reports its firmware first — and the *chip* is not answering, usually left in OCD state by a session cut off at the USB. Replugging does nothing; **power-cycle the board**. "It has power" ≠ "it was reset". §1.6②e-4 |
| `csplus_flash_info` says `E3000207` | The emulator sees no supply voltage on the target. The board is not powered |
| The target halts on its own, with no breakpoint set | Breakpoints AND action events both survive across sessions, and they are **two separate lists** — `csplus_breakpoint clear` does not reach the events. Clear both at session start. §1.6②d-2 |
| The **product** misbehaves — buttons dead, display sluggish — but nothing halts | Same cause, worse disguise: a leftover action event on a **hot** address costs an internal halt on every hit. Suspect the event before the firmware. §1.6②d-2 |
| `csplus_observe` returns all `null` | Check `AccessMemory-PermitToStopAndRead` first — see above. §1.7bb-3 |
| A read during execution fails with `E1203129 Real-time RAM monitoring failed` | **Not the same as `E1212294`.** Reading is permitted; the mechanism failed this once and usually clears by itself — retry rather than concluding. Permanent only if the CPU enters HALT/STOP, which cannot be monitored at all. §1.7bb-4 |
| A whole set of globals reads back as `0` | Usually that build does not execute that code at all. Read its `main` first. §1.7e |
| Wanting to "list all symbols without parsing the map" | CS+'s function and variable lists **always return 0 entries** headless. Use `csplus_call_graph` / `csplus_map_analysis` |
| Generation reports "all 12 files rewritten" | That is **normal** and does not mean anything changed. Look at `changedBeyondHeader` |
| A peripheral setting was accepted but the silicon disagrees | The engine silently substitutes a value it can represent. `csplus_set_peripheral_config` round-trips through CS+ to show the truth; do not turn that off |

---

## Where to write code

`r_cg_*.c`, `r_cg_*.h`, `r_systeminit.c` and `r_main.c` are generated. The only
place that survives regeneration is between these markers:

```c
/* Start user code for <section>. Do not edit comment generated here */
        // ← only this survives
/* End user code. Do not edit comment generated here */
```

**And that depends on the project's output mode.** Under `Overwrite`, not even
the marked region survives — measured, not inferred. Call
`csplus_list_user_code_regions` first; it reads the mode and changes its advice.

For anything substantial, add your own `.c` and register it with
`csplus_modify_project_files`. A `.c` that is not registered is never compiled,
however long you spend editing it.
