---
name: csplus-debug-hardware
description: >-
  Debug an RL78 target through CS+ over E1/E2/E2 Lite or the Simulator -- open a session, set breakpoints and data watches, read variables, registers and SFRs, step, continue, and observe a running target. Load this before any csplus_debug_*, csplus_breakpoint, csplus_observe, csplus_action_log, csplus_read_memory or csplus_evaluate_expression call. It carries the measurements that make ordinary debugging instinct wrong here: run restarts from reset rather than continuing, a running target can be read at 1 Hz but only once one project setting is changed, and a timed-out command leaves the emulator needing a physical USB replug.
---

Everything below was measured, mostly on an E2 emulator Lite. A conclusion is
not assumed to generalise beyond what was measured — where Simulator and E2 Lite
differ, both are given.

**The four rules that cost the most if missed**

1. `run` is a **reset**, not a continue. Use `continue` (§1.6②c-2).
2. A command timeout is fatal to the whole connection, and on an E2 Lite the
   emulator wedges until someone physically replugs the USB.
   Never use `run` with `waitForBreak` to ask whether some code runs (§1.7).
3. Never hard-kill anything holding a debug session. One `taskkill /F` equals
   one physical replug (§1.6②e-3).
4. Breakpoints are global and survive across sessions. Clear them first (§1.6②d).

---

## 1.6 Three pitfalls of the 61246 socket

**① Booleans must be Python-shaped**: CS+ expects `True` / `False`
(capitalised). Sending JavaScript's `"true"` is read as false, and
`ResumeDebugSession` then returns immediately instead of waiting for a
breakpoint. Always use `pyBool()`.

**② A failure reply is multi-line**:

```
Failed: E1710124 Please connect to the debug tool before downloading.
[direct cause] Already disconnected.(C0602001)
```

The second line is the real reason. After seeing `Failed`, `IsClient` waits
250 ms to collect the following lines before throwing. That is also why commands
must be **strictly serialised** — the protocol carries no request id and pairs
replies by order.

**②b A timed-out command poisons the whole connection**.
With no request id, a command that times out and replies later has that reply
matched to the *next* command — every memory and register read after it is
silently misaligned, and looks entirely normal. So a command timeout is treated
as **fatal to the connection**: tear it down and start again, never try to carry
on. Trigger: `run(waitForBreak)` aimed at a breakpoint that is never reached,
where CS+ can stop servicing the socket for minutes.

**②c `ResumeDebugSession` is a restart, not a continue**.
There is **no continue** among the 27 socket commands. With breakpoints cleared,
running 2 seconds after each resume then suspending, against a 4 Hz timer ISR
counter:

```
run 1: g_it_count = 8      run 3: g_it_count = 8
run 2: g_it_count = 8      run 4: g_it_count = 8
```

Continuing would have given 8 / 16 / 24 / 32. A value of 30000 written into RAM
before the resume read back as **0** afterwards — that is the startup code
reinitialising `.data`, i.e. a reset.

**This turns ordinary debugging technique into a lie**: "run → hit → run → hit
again" produces the same PC and the same variable values twice, which looks
exactly like a program that does not progress.

**②c-2 But CS+ does have a continue — just not on the socket**:

The line above used to say "CS+ has no continue", and that was wrong. What has
no continue is **this socket**. The Python API has always had
`debugger.Go(goOption = GoOption.Normal)`, documented as "This function
continues program execution", with `Normal` meaning breakpoints active and no
wait. And `debugger` is right there in the daemon script's scope — **inside the
CS+ process that holds the session**. The only reason it was out of reach is
that the script called `sleep(3600)` after `server.Start()`.

So the daemon script now also runs a **command loop** (`daemonScript` in
`daemon.ts`): poll a request file, execute, write a reply file, paired by
sequence number. The socket is unchanged; this is a narrow second channel beside
it, carrying only what the socket cannot express. It backs
`csplus_debug_control`'s **`action: "continue"`**.

Measured (break in `update_display` → write a variable → continue → suspend
2 seconds later):

```
at the break     pc=0x4887  display_level=1   (the value loaded from flash)
write            display_level=2
2 s after continue    pc=0x792   display_level=2   P0=0x01
```

`display_level` still being 2 is the proof there was no reset — a reset would have
`startup_init()` load 1 back from data flash, which is exactly where the 1 seen
at the break came from.

**So "break → change a variable → carry on" is now possible**, which is what
the GUI's Go button always did and this interface previously could not. Three
ways to watch progress: **`continue`**, **step**, or clear the breakpoints and
let it free-run for a fixed time. **`run` is still a reset** — never use it as a
continue.

⚠️ There is deliberately **no** wait-for-break variant: blocking inside the
script stops the command loop from being serviced, and an uncancellable wait is
exactly what wedges an E2 Lite (§1.7). To wait, `continue` and then poll
`csplus_debug_status`.

**②c-3 What else is on this channel**:

| action / tool | Python API | Measured |
|---|---|---|
| `csplus_debug_control` `continue` | `debugger.Go(GoOption.Normal)` | ~370 ms |
| `csplus_debug_control` `stepOver` | `debugger.Next` | 121–374 ms |
| `csplus_debug_control` `stepOut` | `debugger.ReturnOut` | 1054 ms, one step out of `sample_adc` |
| **`csplus_write_register`** | `debugger.Register.SetValue` | the socket can read but not write |
| **`csplus_backtrace`** | `debugger.Where` | 30 ms |
| **`csplus_disassemble`** | `debugger.Assemble.Disassemble` | accepts a symbol, a hex address, or `"pc"` |
| **`csplus_action_log`** | `debugger.ActionEvent.*` | recording without halting, see §1.7bb-2 |
| **`csplus_breakpoint` `watch`** | `debugger.Breakpoint.Set(BreakCondition)` | data breakpoint, see §1.7d-2 |

**Blocking does not starve the socket** (measured): while the script slept for 6
seconds on purpose, `IsDebugSessionRunning` / `GetRegister` /
`SuspendDebugSession` all answered in 0–10 ms. So blocking operations like
`stepOver` / `stepOut` are safe — if something really hangs, the socket can
still suspend the target.

⚠️ **Any op that returns data must convert .NET values explicitly with `int()`
/ `str()`.** A `json.dumps` serialisation failure is raised **outside** the
per-command try/except and used to be swallowed by the outer `except: pass` —
**no reply, no error, just a timeout**, while the loop went on happily serving
the next command. That is how `debugger.Where` was misdiagnosed as "takes over
90 seconds" when it actually takes 30 milliseconds: `StackInfo.Number` was not
converted. A serialisation failure now reports itself as an error.

`Where`'s raw string is `"   0: function.c#update_display()#2423"` — with
indentation and a 0-based index prefix that the manual's example does not show,
while `StackInfo.Number` is 1-based. The tool strips the index prefix and the
`()` so the function name can be fed straight to `csplus_breakpoint` /
`csplus_disassemble`. The "may be inaccurate" notice **is itself an entry in the
list** (its `Number` is `None`), so where the frames stop being trustworthy is
something you can determine rather than something a human has to eyeball.

⚠️ **`Register.SetValue` signals refusal by returning `False`, not by raising.**
The script converts `False` into an error, because otherwise a non-existent
register name presents as a successful write. Measured: `not_a_register` does
return `False`. The tool also **reads the value back** — CS+ accepting a write
and the register actually holding that value are two different things.

**②e After the connection is torn down, three places still claim it is there**:

After a timeout tears down the socket, `CubeSuite+.exe` is **still alive**, and
so:

| Where | What it did | Consequence |
|---|---|---|
| `csplus_debug_control` | `sessionLost` only added a `warning` and still returned `jsonResult` | A caller checking `isError` reads success; the `pc: null` beside it looks like "could not read PC" rather than "nothing ran" |
| `daemon.start()` | saw the child still alive and did `return this.status()` | Hands back a **disconnected** client; the next command fails with "No CS+ daemon is running" — right after start reported success |
| `DebugSessionManager.start()` | returned immediately if `sessionId` was still set | start becomes a no-op, and every later command targets a session that was never opened |

The cost was real: a "breakpoint hit" was recorded as fact, turning "the I²C
slave responded" into "the slave NACKed". All three are fixed (`sessionLost`
returns `errorResult`; a lost connection shuts that CS+ down and starts a new
one; `sessionId` is only reused when `daemon.status().connected` is true).

**②e-1b Pausing an already-stopped target is not a failure**. CS+ answers `E1710024 Failed to stop the debugging tool /
[direct cause] User program has been stopped.(E1200769)` — which reads as the
debug tool refusing, but is a no-op. It came up twice during end-to-end
verification, both times because the target happened to stop between our own
status check and the pause. `suspend()` now checks the state first and treats
that error code as "already stopped", and `csplus_debug_control`'s `pause`
returns `alreadyHalted: true`.

**②e-2 A fourth place: `stop()` itself**.
`TerminateDebugSession` is the step that makes CS+ disconnect the debug tool,
and it **can fail** — observed when ending a session while the target was still
running. The old `stop()` wrote the failure to one log line and shut CS+ down
anyway, so the tool reported "Debug session ended and CS+ shut down." while the
emulator was left claimed and needing a replug. The next connection failure then
looks like a brand-new hardware fault instead of the consequence it is.

Now: suspend first, then terminate, retry once on failure, and **report the
outcome** (`debugToolDisconnected: false` plus what to do about it). The log also
records `err.message` rather than the Error object — that serialises to `{}`,
which is how the one reason that actually mattered got lost.

⚠️ **But not every terminate failure means that** (fixed 2026-08-13). A direct
cause of `Already disconnected (C0602001)` says CS+ was **not** holding the debug
tool, which is the opposite of the situation the warning describes — and the
warning was being issued for it anyway. Being told the emulator is probably
claimed and may need a physical replug, when nothing is claiming it, is how a
cable gets pulled for no reason, turning a non-event into a lost session.

So this one case now reports `debugToolDisconnected: true` with a note saying
nothing was left claimed. Every other terminate failure keeps the full warning,
which is the part worth checking when reading the reply: the benign branch is
keyed to that one cause, not to "terminate failed".

**②e-3 A wedged emulator has no software recovery path**.
Which is why none of the above is merely a quality issue — without physical
access to the board, one wedge ends the work.

```
pnputil /restart-device "USB\VID_045B&PID_82A0\E2L:_9XX000000X"
  → Failed to restart device: Access is denied.     (and exit=0 — even that lies)
```

It needs elevation, which a normal session does not have. The device's class in the device
tree is **`USBDevice`**, not `USB` (looking with `Get-PnpDevice -Class USB`
finds nothing, and that negative result is false).

**Rule: never hard-kill anything holding a debug session.** One `taskkill /F`
equals one physical replug.

`csplus_cleanup` used to do exactly that — **the tool for clearing a wedged
state was a reliable way to create one**. It now goes through the socket's
`Terminatecsplus` first (a real shutdown, where CS+ disconnects the emulator on
its way out), waits 12 seconds, and force-kills only what refuses; and when it
does force-kill it **says so**, along with "check `csplus_flash_info`, and
E3000204 means the USB needs replugging". The socket is cross-process, so even
an **orphaned CS+** left behind by a killed parent can be recovered.

⚠️ **"Cross-process" only holds while nobody else is connected**. The Integration Service serves **one client**. A second connection
is *accepted* — TCP completes in about 2 ms — and then nothing ever comes back;
later attempts do not complete at all:

```
first extra client   connect OK in 2ms, then silence until the timeout
subsequent clients   connect itself times out
```

So every cross-process route through this socket fails as a plain timeout while
another process is holding it, and a timeout is indistinguishable from "no CS+
is running". That is what happened to `csplus_cleanup`: it reported
`exitedCleanly: []` and force-killed a perfectly healthy CS+ that simply
belonged to somebody else — the exact move that leaves the emulator claimed.

**Where it fails is at `connect()`, not at the command after it.** `IsClient`
opens with a `GetStatus` handshake and refuses to go on unless the answer starts
with `Ready for input`, so "connected" already means "answered once". A CS+ that
is busy with another client accepts the TCP connection and never answers that
first line, which is why the failure arrives before any real command is sent.

Two consequences worth holding onto:

- **A timeout on 61246 does not mean CS+ is absent.** `probeCsPlusSocket()`
  distinguishes the cases by treating only `ECONNREFUSED` as absent and anything
  else as "something is there": `absent` / `busy` / `serving`.
- **Whatever holds the socket is the only thing that can close that session
  cleanly.** Kill it and CS+ never disconnects the debug tool. Anything
  long-running that holds a session should therefore expose its own way to be
  asked to stop — signals are not enough, because a process started without a
  console never receives Ctrl-C (measured: a `CTRL_C_EVENT` delivered through
  `AttachConsole` returned success and did not reach it).

Reading is safe, though: probing the socket while another client holds a live
session was measured not to disturb it — 0/17 expressions failed before and
after, with values still changing.

`daemon.start()` does the same: before starting a new one, probe 61246, and if
someone is there ask them to leave cleanly rather than starting a second
instance to fight over the same emulator.

Related: after `stop()` force-kills, **wait for the process to actually exit**.
`child.kill()` only sends the request; returning immediately lets the next CS+
start while the old one still holds the emulator. And a force-killed CS+ never
gets to disconnect the debug tool, so the E2 Lite stays wedged until the **USB
is physically replugged** (measured `E3000204`, five consecutive programming
attempts all failing, while `rfp-cli` could still list the emulator's serial).

**②e-4 `E3000105` is a different failure from `E3000204`, and the fix is
different too**. Both come back from
`csplus_flash_info` and both read as "it won't connect", but they fail at
opposite ends of the cable:

```
[Error] E3000204: An error occurred while communicating with the tool.
   → the EMULATOR is wedged.  Fails before the target is ever addressed.
   → fix: physically replug the E2 Lite's USB.

[Error] E3000105: The device is not responding.
   → the emulator is FINE.  It connects, reports its firmware, and then the
     CHIP does not answer.
   → fix: power-cycle the BOARD.  Replugging the USB does nothing.
```

The tell is in the output *above* the error, which is why the raw text is worth
reading rather than just the code: on `E3000105` the tool half completes —
`Tool: E2 emulator Lite (9XX000000X)`, `Tool Firmware Version: V3.05.00.000`,
then `Connecting the target device` and only there the failure.

The cause here was a debug session **cut off at the USB** while the target was
under debug control: the chip was left in OCD state, CS+ never got to release
it, and the serial-programming entry sequence needs a chip coming out of a clean
reset. `speed: 250000` and `wideVoltage: true` both reproduced it identically —
worth running, because they cheaply rule out signal integrity and supply margin.

⚠️ **"The board has power" and "the chip has been reset" are different claims.**
The user confirmed the first and the fault persisted; power-cycling the board
cleared it on the first attempt (`Connected to <part>`). Ask for the second
one specifically.

Do **not** reach for `voltage: 3.3` to force a power cycle from the emulator on
a board that supplies its own — two sources feeding the same rail can damage
hardware. That one needs the user to say yes.

**②d Breakpoints are global, and survive across sessions**: CS+ stores them in
the project's user data. The next `csplus_debug_start` runs into whatever the
last session left behind and halts even though you set nothing. Run
`csplus_breakpoint` with `clear` first.

**②d-2 So do action events — and `csplus_breakpoint clear` does not touch them**.
They are a **separate list**, and one
left behind by an earlier session is fully live: it records, and it halts the
target at its address.

A fresh session, nothing armed by us:

```
csplus_breakpoint  clear   →  breakpoints: []       cleared, and stayed empty
csplus_action_log  list    →  1 event: Python ActionEvent0001
                              at update_display, recording display_level
csplus_action_log  drain   →  551 results           it had been recording all along
target found halted at 0x487A = update_display's first instruction
after clearing it: ran 20+ seconds without stopping
```

That event was created in the previous day's session. Whether it survived the
`clear` issued back then or CS+ re-materialised it from project user data saved
earlier was not determined — the actionable fact is the same either way: **an
action event can be there when you did not put it there**.

This also explains what §1.7bb-2 previously left unexplained. "The target is
occasionally found stopped at the event address" had two causes, not one: the
internal halt sometimes not releasing, and — the case that had gone unnoticed —
an event nobody in this session armed.

**A leftover event can break the product.** In one case the leftover was a `scan_keys` logger recording
`P2,P14,last_key`, armed the previous session and never drained because the
connection dropped. The reported symptom was not a halt at all — it was
**"the buttons don't respond"**:

```
armed at scan_keys, which runs every main-loop pass
  → the user presses buttons, nothing happens on the LCD
after csplus_action_log clear, same firmware, same board
  → buttons work normally, confirmed by the user
```

Nothing halted visibly and nothing errored. `scan_keys` is on the hot path, so
the per-hit internal halt (measured in §1.7bb-2) landed on **every keyboard
scan** and starved the scan of the timing it needs. The firmware was never at
fault, and neither was the hardware — but every symptom pointed at them.

So the cost of a leftover event scales with **how hot the address is**. On
`update_display` it showed up as an occasional halt; on `scan_keys` it
looked like a dead product. Both are the same event doing the same thing.

**So the session-start ritual is two calls, not one:**

```
csplus_breakpoint  clear
csplus_action_log  clear      ← separate list; the first call does not reach it
```

**③ `ReadMemory` formats each byte with `%x`, unpadded** — so the reply length
varies and is ambiguous:

```
16 bytes of 0x00  → "0000000000000000"  (one "0" per byte)
16 ordinary bytes → "F6BF2EFBF0EF303412BF4EFDB2EF"  (28 characters)
```

Any byte below 0x10 makes it impossible to split. Use `readMemoryBytes()`: pair
the characters when the length is exactly 2N (which is provably unambiguous),
and otherwise fall back to reading byte by byte.

## 1.7 RL78 hardware debugging needs the OCD option byte

`rfp-cli` programs in **flash programming mode**, which does not need on-chip
debug. The CS+ debugger uses **OCD mode**, which does. So "RFP connects but the
debugger does not" is a normal and common combination.

How to check: parse the `.mot` and look at address `0x000C3`; bit 7 clear means
OCD is off.

How to turn it on: the link option `-ocdbg=85`
(`csplus_modify_build_settings`'s `linkAdditionalOptions`), then rebuild and
**program with `rfp-cli` first** (RFP can write without OCD), after which the
debugger can connect.

⚠️ Use `0x85` (erases flash on an ID mismatch — recoverable). **Do not** use
`0x84` (no erase; an ID mismatch locks the chip permanently).

**The option bytes have two sources, and they can contradict each other**.
Both the link option's UI fields
(`LinkOptionUserOptByteValue-N` / `LinkOptionOcdbgValue-N`) and "other
additional options" (`LinkOptionOtherAdditionalOptions-N`) become rlink command
line arguments, and CS+ puts the UI fields **first** — so a duplicate in the
additional options **wins by coming last**.

One real project carried both sets at once: the UI fields said `FFF3EA`/`84`
(watchdog on, and the OCD value that locks the chip), the additional options
said `EFFFEA`/`85`. The image was correct purely because the latter won. The
build succeeded with zero warnings, the UI displayed the chip-locking value, and
**nothing anywhere reported it**.

`csplus_option_bytes` exists for this: read `0xC0–0xC3` from the `.mot`, read
both sources from the `.mtpj`, compare all three, and flag `0x84`, OCD being
off, and "this UI field is overridden but is itself a dangerous value". The
precedence has an official basis (CC-RL's `-USER_OPT_BYTE` / `-OCDBG` notes):
**command line option > the assembler's `.option_byte` section > the device
file**.

Only `0xC3` (OCD) and `0xC0` bit 4 (watchdog) are decoded — those two have
measurements behind them. `0xC1` (LVD) and `0xC2` (flash mode + fIH frequency)
return the raw value with a pointer to the hardware manual, and are
**deliberately not decoded**: a clock table assembled from memory is precisely
the kind of thing this tool exists to prevent.

Also: `run(waitForBreak)` **blocks forever** if the target never stops. Always
pass `waitTimeoutMs`.

⚠️ **But even with a timeout there is a price, and the price is the whole
emulator**: timeout → the socket is torn
down → CS+ never gets to disconnect the debug tool → the E2 Lite stays in
session state → every later `rfp-cli` call returns `E3000204: An error occurred
while communicating with the tool`, and **only a physical USB replug fixes it**.
Note that `-list-tools` still reads the serial at that point and looks fine;
what is actually broken is the firmware handshake.

So to probe "does this line of code ever execute", **do not use `waitForBreak`**.
Instead:

```
csplus_breakpoint set → csplus_debug_control run(waitForBreak:false)
→ wait N seconds → csplus_debug_status
```

`running:false` means the target stopped by itself, i.e. it was hit;
`running:true` means it was not, and you can `pause` then (the target is alive,
so that pause will certainly answer). Same answer, and the socket was never
forced to wait.

## 1.7b Read SFRs by name, never with `csplus_read_memory`

`csplus_read_memory` **cannot reach the SFR area**, and the way it fails is by
returning a plausible-looking value. Take `PM2` as a control (`R_PORT_Create`
sets it to `0xFF` explicitly, and nothing else in the project touches it):

| How it was asked | Answer |
|---|---|
| `csplus_evaluate_expression` by name, `PM2` | **`255` = `0xFF`** ✅ |
| `csplus_read_memory` at `0xFFF22` (the correct physical address) | `0x00` ❌ |
| `csplus_read_memory` at `0xFF22` (the number in iodefine) | `0x8F` ❌ |

Both addresses are wrong, and **neither reports an error**. The first time this
came up, 13 registers all read back `0x00`; the second time the `0x8F` led to
the inference that "the port mode does not match what the driver intends" —
entirely fabricated.

The address rule itself, for the record (even though it does not help
`read_memory`): SFRs in `iodefine.h` are 16-bit `__near` pointers with an
implied `0xF` page — `PM2` written as `0xFF22` is really `0xFFF22`, and
`IICCTL00` written as `0x230` is really `0xF0230`.

**To find out which registers this part has and what they are called, use
`csplus_list_sfr`** (added 2026-08-10). It goes through `debugger.GetIORList`
and returns all of them at once — one part has **488** across 13
categories (`ADC` / `PORT` / `INT` / `CLOCK` …) — and it **gives their current
values too**:

```
PM0  255  SFR  1  0xfff20        ← matches the 0xFF read via the expression evaluator in §1.7b
P1    64  SFR  1  0xfff01
```

So "what state is this peripheral's registers in" is one call, instead of one
call per name.

**Conclusion: ask for peripheral registers by name with
`csplus_evaluate_expression`.** CS+'s expression evaluator knows every SFR name
and returns a decimal integer. Measured: all six mode registers matched what the
drivers intended, including the two that `R_PORT_Create` sets and then the timer
(`PM1 &= 0xBF`) and IICA0 (`PM6 &= 0xFC`) modify afterwards.

**This is enforced in the code**: `csplus_read_memory` and
`csplus_write_memory` **refuse outright** for `0xFFF00–0xFFFFF` (SFR) and
`0xF0000–0xF07FF` (second SFR), and point at `csplus_evaluate_expression`. Use
`allowSfr: true` only to reproduce the behaviour itself. Addresses in
`0xFF00–0xFFFF` are not blocked — that is legitimate code flash on a 64 KB part
— but come with a note: if that number was copied out of `iodefine.h`, you are
missing the `0xF` page.

## 1.7bb The target can be read **while running**; it does not have to be stopped

This overturned the previous approach. On the Simulator, with the target running
at full speed:

```
GetExpressionI("counter")   561775  →  7780300 one second later    the value really moves
ReadMemory(0xFEF00, 4)      fa eb 09 00                            the same counter, same moment
GetRegister("pc")           0x165                                  readable while running
```

No suspend at any point. So to watch how a variable changes, **do not halt**.

Stopping to read costs twice over, and both costs produce plausible fake data:

1. **Halting changes the thing you are measuring.** On real hardware, stopping
   every 200 ms stops the display-refresh interrupt with it and the backlight
   goes dark — what you measure is a machine that is stopped most of the time.
2. **Running again with `run` afterwards is a reset, not a continue** (§1.6②c).
   So a halt→read→`run` loop gives **N independent runs from zero**, not a time
   series of one run. Every value is plausible and every meaning is wrong. To
   carry on, use `continue` (§1.6②c-2).

This is packaged as `csplus_observe`: give it a set of expressions and a sample
count, and it neither suspends nor resumes, returning a series per expression
plus a `changed` verdict.

### 1.7bb-2 The genuinely non-halting way to observe on an E2 Lite: `csplus_action_log`

On real hardware `csplus_observe` can only sample by halting (§1.7bb below), and
that stops the interrupts too. **`csplus_action_log` does not pay that price** —
a CS+ action event records the value of an expression as the program passes an
address, and lets it carry on.

```
arm "display_level,press" at update_display, free-run 6 seconds
→ 10 results:  display_level = 0x1, press = 0x33b
→ running: true throughout
```

The rate grows linearly with the window (3 s → 6, 6 s → 11, 12 s → 21, a steady
~1.7/s; another session gave 24 in 6.7 s and 43 in 9 s, ~4/s).
`GetLine = 10000`, so the buffer is not the constraint.

⚠️ **But "it is not a concealed break-resume" was wrong** (corrected
2026-08-11). The original argument was that one suspend plus one continue costs
~0.7 s, so 1.7 per second would need 119% of the wall clock and is arithmetically
impossible. That 0.7 s is the cost of **our own socket round trip**, not of CS+
breaking, evaluating and releasing inside its own process. There is no reason
for those to be the same order of magnitude, so the arithmetic proved nothing.

The counter-evidence is measurable. Pausing with an event armed, where the PC
lands:

```
event armed     0x487A  0x487A  0x487A  (plus one "already stopped", also 0x487A)
event cleared   0x48D9  0x64D1  0x794
```

`0x487A` is the first instruction of `update_display` (confirmed with
`csplus_disassemble`). Four out of four land there with the event armed, three
out of three land elsewhere without it — **the debugger really does take control
at that address**.

That said, `IsDebugSessionRunning` reports running throughout (10 samples out of
10), interrupts keep running and the backlight does not dim. So the accurate
statement is: **it is a very short internal halt, too short to observe, but not
zero**. Against halting mode at ~0.7 s per sample and seconds frozen at a time,
this is still the only usable way to observe on real hardware — just **do not
treat it as completely non-perturbing**.

⚠️ **Two places where CS+ fails silently; the tool converts both into errors:**

1. **`ActionEvent.Set` returns `None` while the target is running** — no
   exception, no event set, and not one result afterwards. Left alone, "does
   this code ever run" gets a confident, wrong "no". **Arm it while halted, then
   continue.**

   ⚠️ **But `None` does not mean it was not set**. `Set` has also returned `None` with the
   target **halted** while the event was created regardless — `Information()`
   listed `Python ActionEvent0001` and the next drain carried its results. So
   treating `None` as failure was wrong, and wrong in exactly the opposite
   direction from what the check was for: **it reported a working event as
   broken**. It now treats the **return value as a hint and the list as the
   answer** (the same reasoning as `csplus_write_register` reading back), and
   only fails when neither shows anything.

   **The trigger was found later: arming a duplicate event** — same address,
   same expression. The first `Set` returns a number, the second returns `None`;
   CS+ does not create a second one, and does not say so. Measured by arming
   `update_display` / `display_level` twice in a row: first `eventNumber: 1`,
   then `None`, with exactly that one event in the list. After the fix the second
   returns `confirmedByList: true` plus a note that it may be the one just
   created or one that was already there — because the list cannot tell those
   apart. Control: arming a non-existent symbol is still an error (nothing in
   the list), so the check has not been defeated.
2. **`Get` clears as it reads.** The same result cannot be read twice. A second
   drain returning 0 is correct, not a sign the event is broken.

**Draining while running is safe**: the target ran for
another 12 seconds after a drain. That said, the target is occasionally found
**stopped at the event address** — three separate sessions (12 s, 12+12 s, 15 s;
20, 6 and 25 results) failed to reproduce it, draining is not the cause, and
neither is clobbering `de` with `0xBEEF`.

The pause-landing measurement above gives it an explanation: since the debugger
takes control at the event address every time, "stopped at the event address" is
not mysterious at all — it is **that internal halt occasionally not releasing**.
The rate is low (8- and 9-second free runs in the same session were both fine)
but not zero. So `drain` **reports `targetRunning`** — do not assume it is still
going; nothing is recorded while it is halted, and a `continue` resumes it.

⚠️ **There is a second cause, and it is the more common one**: the
event may not be yours. Action events survive across sessions and are a separate
list from breakpoints, so a target that halts at an address you never armed is
usually a leftover, still recording. See §1.6②d-2 — clear both lists at session
start and this stops happening.

Choosing between `csplus_observe` (sampling by halting) and `csplus_action_log`
(recording without halting): use the former for **a snapshot of a set of values
at an arbitrary moment**, and the latter for **the value each time a particular
address is passed**.

⚠️ **"Does not disturb the timing" is relative, not absolute** — this section
used to say it flatly, and 2026-08-12 disproved it. The debugger takes control at
the event address on every hit, so the real cost is *per hit*: negligible on a
cold address, and enough to make a product look broken on a hot one. An event on
`scan_keys` stopped the buttons responding at all (§1.6②d-2). Compared with
`csplus_observe`'s ~0.7 s per sample it is still far cheaper — that comparison
is what the original claim was really about — but **pick a cold address**, and
if the firmware misbehaves while an event is armed, suspect the event first.

⚠️ **All of this holds on the Simulator only. On an E2 Lite it is the other way
round**.

On real hardware every read while running **fails outright** — 6 samples × 5
expressions, all of them, with every symbol valid:

```
Failed: E1710090 Failed to read the value of the variable.
[direct cause] User program is running.(E1212294)
```

🔴 **The explanation below is WRONG, and so is the "other way round" above. Read
§1.7bb-3 before believing either.** They are left in place because the reasoning
is the instructive part: a refusal that names a hardware mechanism was taken as
proof of a hardware limit, and it was a project setting that ships off.

The reason is that RL78 needs **real-time RAM monitoring (RRM)**, which covers
only a reserved region (that is what CC-RL's `-RRM` link option reserves).
Without a reservation, the expression evaluator refuses outright while running —
it does not read a wrong value.

**That is why `csplus_observe` used to return a solid column of `null` on an E2
Lite, spending 12 seconds to collect nothing. Not any more** (rewritten
2026-08-10): it has a `mode` parameter defaulting to `auto`, which reads one
sample without halting and switches to halt→read→continue **when any expression
was refused specifically because the target is running**. Keying the switch on
the `E1212294` direct cause is deliberate: using any read failure as the trigger
would mean one mistyped variable name starts pointlessly stopping a running
machine.

> The condition was **every** expression until 2026-08-13 (`6bba82a`). A single
> typo among four names made the set mixed, so the fallback never fired and the
> three valid expressions came back `null` instead of halting once. `some`, not
> `every` — `src/tools/debug/csplus-observe.ts`. What did **not** change is
> keying on the cause rather than on failure-in-general.

On an E2 Lite (5 expressions × 6 samples):

```
mode = halting (switched automatically)  6 samples all with values, 0 failures   ← previously 30/30 failed
elapsedMs 7620   haltedMs 4372   targetRunning true
task_state 3 distinct values, refresh_count 2 → changed
pc different every sample: 0x761 0x4887 0x789 0x717 0x5E0C 0x46E0
```

⚠️ The cost is reported honestly and should not be ignored: of those 7.6
seconds, the target was **stopped for 4.4**, and its interrupts with it. The
`perturbation` field in the reply is about exactly this — the values come from
one continuous execution (guaranteed by `continue`), but **the timing is not
representative**.

~~**On an E2 Lite, sampling a variable means stopping.**~~ **Not true — see
§1.7bb-3.** It is true only while `AccessMemory-PermitToStopAndRead` is `No`,
which is how projects ship. Everything below still applies when it is off, and
still applies to any read taken with `mode: "halting"` deliberately.

And `run` is a reset, not
a continue (§1.6②c), so there are three ways to build a time series:
**`continue`** (§1.6②c-2 — genuinely resumes from the current PC with RAM
intact, and the most correct option for a sampled series), **`step`** (measured:
`min_wait` 11971 → 11972, PC back at the top of the loop), or **free-running for
a fixed time and stopping once per sample**. **Do not** use a halt→read→`run`
loop; that gives N independent runs from zero.

Note also that `csplus_observe` reports "could not read" separately from "no
such symbol", so a read failure **does not mean the symbol is wrong** — do not
go looking in that direction.

## 1.7bb-3 An E2 Lite CAN be read while running. It is one project setting

Everything above treats "reads during execution are refused" as a property of the
hardware. **It is not.** It is this, and it ships off:

```
DebuggerProperty-OptionalProperty-AccessMemory-PermitToStopAndRead   No
```

which is the property panel's **[Access memory while running] > [Access by
stopping execution]**, and `debugger.Option.AccessStopExecution` in the Python
API. A project may already have its companion `AccessMemory-UpdateDisplayInExecution`
set to `Yes`; on its own that does nothing.

Flipping it to `Yes` — 4 occurrences in the `.mtpj`, one per debug-tool config —
and changing nothing else:

```
BEFORE  mode "running"  →  every read E1212294, 4/4 null
AFTER   mode "running"  →  16 expressions × 15 samples, readsFailed 0,
                           no haltedMs at all, target running throughout
```

The values move between samples (`adc_raw` 1898↔1900, `TDR01` 4571↔4568,
`measured_value` −1↔−2), so these are live reads of a running target, not a
cached snapshot.

**The cost collapses**, and this is the whole point:

```
halting   30 samples @1s requested → 50.6s elapsed, 21.5s halted (42%)
running   15 samples @1s requested → 16.9s elapsed,  0s halted
                                     ~190ms per sample for 16 expressions
                                     ~12ms per expression
```

So **true 1 Hz monitoring of a running instrument is available**, which the
halting path could never deliver — at 1 Hz it left the target stopped ~70% of the
time.

### Why this went unnoticed for so long

Two true statements combined into a false one:

1. The refusal names a mechanism — `User program is running (E1212294)` — which
   reads like a capability verdict rather than a permission one.
2. The CHM says the **RRM function** proper is `[IECUBE][Simulator]` only, which
   is correct. What it also says, further down the same page, is that E1/E20/E2
   Lite get the **RAM monitor function** instead — *"reads … through software
   emulation by briefly halting the program (the pseudo-RRM function)"*.

So the E2 Lite does have a during-execution read path; it is CS+ halting the
target so briefly that nothing observes it. `PermitToStopAndRead` is the switch
for precisely that, and its own wording gives it away: *"stop execution for a
moment and make an access."*

The `-RRM` **link option is a different thing** and is not what was missing —
`LinkOptionRrm` can be `False` and running reads work anyway. That
option reserves an area for the real RRM function, which this emulator does not
have.

### Two cautions that do survive (both from the CHM)

- **Torn reads.** A 2-, 4- or 8-byte variable whose assignment compiles to more
  than one store can be sampled between the stores, giving a value the variable
  never actually held — the manual's own example is a 4-byte assignment read
  after the low half and before the high half. Single-byte values and values that settle are safe;
  treat a wild outlier in a wide variable as a suspected torn read.
- **Standby.** If the CPU enters HALT/STOP/IDLE the monitor raises a time-out
  error. A device that sleeps cannot be watched this way.

### What to do

Check `AccessMemory-PermitToStopAndRead` in the `.mtpj` before accepting that a
target cannot be read while running. With it on, `mode: "auto"` finds the
non-halting path by itself — the fallback logic was always correct, it simply
never had a working first choice.

## 1.7bb-4 "Cannot read while running" is three different faults

The section above treats `E1212294` as *the* reason a read is refused during
execution. It is one of three, they mean opposite things, and only one of them
is worth acting on:

| Direct cause | Means | Clears by itself |
|---|---|---|
| `E1212294` User program is running | **Not permitted.** `PermitToStopAndRead` is `No` (§1.7bb-3) | ❌ never — change the setting |
| `E1203129` Real-time RAM monitoring failed | **Permitted, but the mechanism failed this time** | ✅ usually |
| `E1245061` Symbol not found | The name is wrong | ❌ never — fix the name |

All three arrive wrapped in the same `E1710090 Failed to read the value of the
variable`, so the direct-cause line is the whole diagnosis.

**`E1203129` is the one that misleads**, because it looks permanent and is not.
The RAM monitor is what serves reads during execution on E1/E2/E2 Lite — the
pseudo-RRM that halts the CPU too briefly to notice — and this code says that
mechanism did not manage it *on this read*.

Seen when opening a session:

```
LaunchDebugSession + download complete, target running
  first read of measured_value   -> E1203129
  all 8 calibration reads         -> E1203129
  ~5 s later                      -> every read succeeds, 0/17 failures after
```

It cleared on its own and did not return.

⚠️ **Renesas documents no cause and no remedy for it.** In `er_E_msglist.html`
the neighbouring `E1203130` carries an `[Action by User]`; `E1203129` has the
message line and nothing else. So the only documented cause comes from the RAM
monitor section rather than the message list:

> If CPU status shifts to the standby mode (HALT/STOP/IDLE) mode, a monitor
> time-out error will occur.

**A sleeping CPU cannot be briefly halted**, so for firmware that enters
HALT/STOP this error is *permanent*, not transient — and no setting fixes it.
That case needs `csplus_action_log` instead.

Why it appears at session start was **not** determined. The timing
(immediately after the session opens, gone within seconds, on a main loop that
never sleeps) is consistent with the monitor not yet being ready, but that is
inference, not a measured cause.

**So never treat a single `E1203129` as a verdict — retry.** The live dashboard
made exactly that mistake: it read calibration once, that one read landed in the
bad window, and the values stayed blank for the whole run with nothing on screen
distinguishing "never obtained" from "genuinely empty". "Read once" has to mean
"read once *successfully*".

## 1.7c To read a few variables, do not `LoadModule`

The `debugger` object in a one-shot `/ps` script is **complete**: `Connect` /
`Go` / `Stop` / `GetPC` / `Memory.Read` / `Watch.GetValue` /
`Download.LoadModule` are all there, with no daemon needed. Reading a handful of
globals through `/ps` is perfectly workable.

**But `Memory.Read(addr)` does not need `LoadModule`.** Loading symbols
**writes the debug monitor into flash** — which is the step that makes
`rfp-cli -verify` MISMATCH afterwards (see the flash skill), and the step that
can leave an E2 Lite needing a physical replug. To read variables, take the
address from the `.map` and read it directly: skip `LoadModule` entirely and
save a flash write.

Two more lessons:

- **Always `Go()` before `Disconnect()`.** Leaving while halted makes the board
  look dead — no backlight, a frozen display, easily taken for "the program
  has crashed" when it is only still stopped.
- **Do not poll with a Stop/Go loop.** Stopping every 200 ms means the backlight
  and the LCD scan (both driven by a timer ISR) never really run, and every
  display state you measure is invalid. To watch something change, read once,
  `Go()` to let it run, and come back next time.

## 1.7d `debugger.Breakpoint.Set()` does not take a file and line

It takes **one** parameter, and that parameter is a .NET object, not
`(file, line)`. Passing the wrong thing raises an argument-count error — the
problem being that if an outer handler swallows the exception, it turns into
"not hit", while the breakpoint **was never set at all**.

To set an **execution** breakpoint, go through the socket (`csplus_breakpoint`'s
`set` already does).

## 1.7d-2 Data breakpoints: asking "what writes this variable?"

That "one object only" signature is exactly why anything **other than an
execution breakpoint** has to go through the script channel — the socket's
`AddAddressBreakpoint` takes only an address and cannot express a condition. The
object's class is actually `BreakCondition` (not the `CreateBreakInformation()`
named in §1.7d):

```python
bc = BreakCondition()
bc.Address    = "task_state"
bc.BreakType  = BreakType.Write     # or Read / Access
bc.Data       = None                # give a value to stop only when that value is written
bc.AccessSize = None                # 8/16/32/64; None for any
debugger.Breakpoint.Set(bc)
```

Packaged as `csplus_breakpoint`'s **`action: "watch"`**. The real value is
**using it together with `csplus_backtrace`**:

```
watch task_state (write) → continue → stops after 153 ms
  r_tau0_channel0_interrupt (r_cg_timer_user.c:64)  <-  main (r_main.c:142)
```

`r_main.c:142` is `task_state = DISP_TASK;` — the writer, named directly. The
conditional version with `watchValue: 4` stretched the time to hit from 155 ms
to 1424 ms, confirming the condition really filters.

⚠️ **Where it stops is "after the access", not necessarily the writing line.**
Two other rounds in the same measurement reported `r_main.c:110` (the top of the
loop, not the write). The innermost frame is a **strong clue, not proof**; to be
certain which line, work backwards from that PC with `csplus_disassemble`.

⚠️ **This chip has exactly one hardware break resource, and the two kinds of
breakpoint are mutually exclusive**:

```
watch alone                              ok
execution breakpoint while a watch is set REFUSED
execution breakpoint alone                ok
watch while an execution breakpoint is set REFUSED
delete the execution breakpoint, then watch ok
```

Note that the socket's `AddAddressBreakpoint` creates a **`Hardware`** type
(visible in `list`'s `details`), so it consumes the one resource a watch needs.
That is why **deleting one specific breakpoint** is a necessity rather than a
convenience — this part has only one, so `clear` would achieve the same thing,
but releasing precisely when swapping breakpoints is the correct habit.

`Breakpoint.Delete` / `Enable` / `Disable` have two pitfalls, both handled in
the script: **omitting the number acts on every breakpoint** (which is why the
tool requires one), and **failure is a returned `False`, not an exception**.

## 1.7e The fast path to an open debug session (timed 2026-08-07)

The actual debug operations — pause, read a value, step — are all **30–400
milliseconds**. What is slow is always what comes before. One session burned 4 minutes, of which only 19 seconds were necessary:

| Action | Time | Verdict |
|---|---|---|
| `csplus_debug_start` timing out once | **~180 s** | ❌ Caused by a residual process; avoidable in advance |
| `csplus_observe` (E2 Lite) | 12.2 s | ❌ Returned all null at the time. Fixed, see §1.7bb |
| `csplus_build` (already up to date) | 8.2 s | ❌ Answered "FAILED" with 0 errors, and did not answer the question |
| `csplus_project_info` | 5.7 s | ❌ The device name is in the `.mtpj` already |
| `csplus_debug_start` (successful) | 19.4 s | ✅ One-off |

**Follow this order and you have a usable session in about 20 seconds:**

```
1. Read the target's r_main.c / sources first   instant; decides which symbols to ask about -- see below
2. Get-Process CubeSuite+ to check for leftovers instant; avoids those 180 seconds
3. Compare the .abs and .c timestamps            instant; replaces the 8-second csplus_build
4. csplus_debug_start                            19 s, one-off
5. csplus_breakpoint clear                       §1.6②d, they survive across sessions
6. csplus_action_log clear                       §1.6②d-2, a SEPARATE list step 5 does not reach
7. everything after this is milliseconds, as long as you do not csplus_debug_stop
```

**Why step 3**: when the build is up to date, `csplus_build` produces no
artifact, so by the rule in §1.1 it is judged `Build FAILED` — **0 errors, 0
warnings, and FAILED**. That is not a malfunction, but it does not answer "does
this need rebuilding". File timestamps do, and for free.

**Step 1 is the most expensive one to skip, and it is a method problem rather
than a tool problem.** In one session the symbols probed first were `press`,
`adc_average` and `loop_index`; they gave a row of zeros, and then went 12 seconds of
observe, 6 SFR reads, 5 map parses and one completely wrong hypothesis ("stuck
in `sample_adc()`'s `while(ADIF == CLEAR)`") explaining them — only for `ADCS=0`
to refute it.

The truth was that the minimal build **never calls `sample_adc()`** at all;
its file header says so: "NO INTERRUPT DOES ANY WORK". Those symbols belong to
the full application, and in this build nothing writes them. **A row of zeros
was not a fault — that build does not run that code.**

So: **read that build's `main` before probing its symbols.** Especially for
minimal or bisect projects, whose whole purpose is to **do less**; asking them
about the full application's symbols necessarily returns 0.

**The cost of a timeout is a chain** (§1.6②e + §1.7): timeout → a residual
`CubeSuite+` holding the emulator → the E2 Lite wedged as `E3000204` → **a
physical USB replug**. Note that `csplus_detect_tools` still reads the serial at
that point and looks entirely normal; what actually tells them apart is
`csplus_flash_info`, which really connects and returns `E3000204` when wedged.

## 1.8 `LaunchDebugSession` connects the debug tool by itself

Do not call `debugger.Connect()` first in the daemon script — it hits
`Already connected (C0602000)`. But **switching debug tool**
(`debugger.DebugTool.Change`) has to be done in the script; the socket has no
command for it. `LaunchDebugSession`'s second parameter is `block_download` —
left at the default `False`, it connects **and** downloads.
