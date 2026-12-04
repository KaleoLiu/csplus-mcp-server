# CS+ MCP Server

MCP server that lets Claude Code drive **Renesas CS+ for CC** (RL78): build, analyse, flash
and debug — headlessly, from the same conversation you write the code in.

```
48 tools · 980 unit tests
```

- **[INSTALL.md](INSTALL.md)** — setup, configuration, troubleshooting
- **[CLAUDE.md](CLAUDE.md)** — development rules and the traps CS+ sets
- **[.claude/skills/](.claude/skills/)** — the field knowledge, loaded on demand:
  `csplus-debug-hardware`, `csplus-flash`, `csplus-codegen`, `csplus-add-tool`
- **[docs/CS+-capabilities.md](docs/CS+-capabilities.md)** — what CS+ can actually be made to do

---

> **[USAGE.md](USAGE.md) is the operating manual** — the irreversible actions, a
> symptom index, and which of the three bundled skills carries the detail. Read
> its first table before attaching hardware.

## Before you attach hardware — read this

**A wedged E2 Lite can only be cleared by physically unplugging the USB cable.**
There is no software recovery. We looked:

```
pnputil /restart-device "USB\VID_045B&PID_82A0\E2L:_9XX000000X"
  → Failed to restart device: Access is denied.     (and it exits 0 while saying so)
```

That needs elevation the MCP server does not have. So if you are testing against
a board you cannot reach — a remote bench, a machine in another building — plan
for someone being able to reach the cable.

What wedges it:

| | |
|---|---|
| A debug command that times out | The socket is torn down, so CS+ never disconnects the debug tool |
| A residual `CubeSuite+.exe` from an earlier run | It is still holding the emulator when the next session starts |
| Force-killing anything that holds a debug session | A killed CS+ gets no chance to disconnect. **One `taskkill /F` equals one physical replug** |

How to avoid it:

- Never use `csplus_debug_control` `run` with `waitForBreak` to find out whether
  some code is reached. Use `waitForBreak: false`, wait, then read
  `csplus_debug_status` — same answer, and the socket is never made to wait.
- Always `csplus_debug_stop` when finished. It suspends before terminating,
  retries once, and **tells you** if the debug tool did not disconnect
  (`debugToolDisconnected: false`).
- To clear a stuck process, use `csplus_cleanup`, not Task Manager. It asks CS+
  to leave over the socket first and only force-kills what refuses — and says so
  when it does.

How to tell: `csplus_detect_tools` **still reports the serial number when the
emulator is wedged**, because that read never reaches the firmware handshake.
The one that can tell the difference is `csplus_flash_info`, which really
connects and returns `E3000204`.

None of this is theoretical — it was measured, more than once, during
development. The rules above are in `CLAUDE.md` §0 and the `csplus-debug-hardware`
skill, so Claude follows them; this section is here so **you** know why a session
sometimes ends with "go and replug the cable".

---

## How it works

CS+ has no real API, but it does have three official automation surfaces. This server
uses all three, picking whichever fits the job:

| Channel | Used for | Cost |
|---|---|---|
| `CubeSuite+.exe /bb` CLI | plain builds | ~6 s |
| `CubeSuite+.exe /ps script.py` | project queries, build settings — anything needing the full API | ~6 s |
| Long-lived CS+ + TCP socket | debugging, where state must persist | ~8 s once, then **milliseconds** |

Scripts sent to CS+ are **IronPython 2.7** (it embeds a .NET Python), and results come
back as ASCII-escaped JSON between markers, so CJK paths survive whatever the console
code page is.

Flashing bypasses CS+ entirely and talks to `rfp-cli`, which is both faster and usable
while the IDE is busy.

---

## Tools

| Category | Tools |
|---|---|
| project (5) | `project_info` `cleanup` `list_project_files` `modify_project_files` `create_project` |
| build (5) | `build` `clean` `get_build_options` `check_syntax` `export_compile_commands` |
| config (3) | `get_build_settings` `modify_build_settings` `change_build_mode` |
| codegen (6) | `generate_code` `enable_peripheral` `peripheral_settings` `set_peripheral_config` `list_user_code_regions` `check_generated_code` |
| flash (6) | `detect_tools` `flash_info` `flash_program` `flash_verify` `flash_erase` `flash_patch` |
| debug (16) | `debug_start` `debug_stop` `debug_status` `debug_control` `read_memory` `write_memory` `read_register` `write_register` `breakpoint` `evaluate_expression` `timer_measure` `observe` `backtrace` `disassemble` `action_log` `list_sfr` |
| analysis (4) | `map_analysis` `explain_error` `option_bytes` `call_graph` |

All names are prefixed `csplus_`.

---

## Three things worth knowing up front

**CS+ always exits 0.** Build failed, command line rejected, script blew up — the exit
code is `0` every time. Success is determined by parsing output and checking that an
artifact actually appeared.

**Code Generator output is not yours to edit.** `r_cg_*.c` is regenerated from the
project's peripheral settings; anything outside the `/* Start user code */` markers is
silently discarded on the next regeneration — and in `Overwrite` mode, so is anything
*inside* them. Call `csplus_list_user_code_regions` before touching those files, and put
real code in your own `.c` added with `csplus_modify_project_files`.

**Code Generator runs headlessly here.** CS+ skips its own initialisation in console
mode, which is why this looked impossible for a while; `csplus_generate_code` repairs
that and presses the button. So the whole loop is scriptable: read the peripheral
settings, change one, regenerate, build. Generation is refused unless the engine
independently reports the same MCU the project file declares — an unloaded engine emits
wrong-register code without reporting any error at all.

**Flashing and debugging need different things from the chip.** `rfp-cli` uses flash
programming mode and works on any RL78. The debugger needs on-chip debug enabled in the
option byte at `0x000C3` — so "RFP connects but the debugger doesn't" is normal, and has
nothing to do with power or wiring. INSTALL.md §8 explains the fix.

**Reading variables while the target runs is off by default, and the error blames the
hardware.** Ask for a variable on an E1/E2/E2 Lite while the program is executing and you
get `E1710090 / [direct cause] User program is running (E1212294)`, which reads like a
statement about what the emulator can do. It is not — it is one project setting:

```
DebuggerProperty-OptionalProperty-AccessMemory-PermitToStopAndRead   No -> Yes
```

In the CS+ property panel: **Access memory while running → Access by stopping
execution**. With it on, nothing else changed, `csplus_observe` reads a running target
with no halting at all — measured at 16 expressions once a second, ~12 ms per
expression, zero read failures. With it off, every sample has to stop the target for
about 0.7 s, so watching a machine at 1 Hz leaves it frozen most of the time and the
firmware visibly misbehaves.

Two cautions survive with it on: a multi-byte variable can be sampled part-way through
an assignment, and a CPU that enters HALT/STOP cannot be monitored at all.

---

## Things that fail silently

These are the ones worth knowing before you trust a result. Each was measured, and each
is now guarded or reported by the tool that hits it — but the underlying behaviour is
CS+'s, and it will still be there if you drive CS+ some other way.

| Behaviour | What you would have concluded |
|---|---|
| CS+ always exits 0 | "the build passed" |
| The code generator with no device loaded still generates | code that compiles, links, flashes, and is wrong on silicon |
| A setting value it cannot represent is quietly replaced | the project file says 12-bit, the chip runs 10-bit |
| `Pull_up = used` on a pin whose `Operation = unused` emits nothing | "the pull-up is configured" |
| Running after a breakpoint **restarts** the program | "my code does not work" — it never ran past the breakpoint |
| A timed-out 61246 command corrupts every later reply | memory and register reads that look fine and are off by one command |
| `rfp-cli` checks only the device *family* | the wrong image programs cleanly onto the wrong part |
| A refused read during execution names the *mechanism*, not the permission | "this emulator cannot read a running target" — it can, once one setting is on |
| CS+ accepts a second client on its socket and then never answers it | "no CS+ is running" — one is, and it belongs to another process |

The general shape: **CS+ prefers a plausible answer to an error.** Nothing here is
detected by exit codes, so every tool in this server decides success from parsed output
and from checking that the thing it asked for actually happened.

---

## Development

```bash
npm run typecheck
npm run build          # tsc + copy src/data into dist
npm test               # vitest
npm run check:fix      # biome
npm run data:messages  # rebuild the message catalogue from docs/chm
```

The fixture under `fixtures/` is a real CS+ project: `sample-project` (RL78/G13, with
Code Generator output).

---

## Scope

RL78 with CC-RL. The CC-RX and CC-RH compilers are present on a typical CS+ install but
are out of scope for this version.
