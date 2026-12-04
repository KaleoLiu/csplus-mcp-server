# Feasibility of the four dynamic-analysis items (trace / coverage / performance / call graph)

The original plan proposed four tools — `csplus_trace`,
`csplus_coverage`, `csplus_performance` and `csplus_call_graph` — and what
shipped was `csplus_timer_measure`, `csplus_map_analysis` and
`csplus_explain_error`. This document is the conclusion after re-checking on
2026-08-07: **only one of the four is possible, and it does not need a debugger
at all.**

The evidence is the official documentation in `docs/chm/` (the Python console
reference and the RL78 debug tool manual) plus measurements on a real project.

---

## Summary

| Item | Debug tools that support it | Possible here? | Outcome |
|---|---|---|---|
| performance | **`[RH850]`** | ❌ Wrong device architecture entirely | Not done |
| coverage | `[IECUBE][IECUBE2][Simulator]` | ⚠️ Simulator only — **and the Simulator does execute ISRs and driver code**, §2 | Deferred **by judgement, not blocked** |
| trace | `[E1][E20][EZ Emulator][COM Port]` + Simulator | 🔴 ~~E2 Lite is not on the list~~ **withdrawn — the manual says read `E1` as including E2 Lite**, §3 | **Unknown, and untested.** One call settles it |
| call graph | No debugger needed | ✅ **Yes, implemented** | `csplus_call_graph` |

> 🔴 **Two of these four verdicts were wrong, and both failed the same way**
> (re-checked 2026-08-17): a **documentation tag list** was read as a capability
> list, and a negative was written down without the one call that would have
> tested it. Details in §2 and §3. `performance` and `call graph` stand.

---

## 1. performance — RH850 only

`docs/chm/PythonConsole/Output/py_Python_function98.html`:

```
debugger.Performance.Get
This function references the result of performance measurement.
[RH850][E1/E2/E2 Lite/E20/Full-spec emulator/IE850A]
```

The device tag is `[RH850]`. The emulator list after it means "on RH850, these
emulators support it", not "this feature supports these emulators". This project
is **RL78 only**, so the item does not exist.

`debugger.Timer.Detail` is the same: `[RH850]` + `[E1/E20/Full-spec
emulator/IE850A]`. The plain `Timer.Get` / `Timer.Set` have no device tag, and
that path shipped as `csplus_timer_measure`.

## 2. coverage — IECUBE and Simulator only

`py_Python_function151.html`:

```
debugger.XCoverage.GetCoverage
This function gets the coverage. [IECUBE][IECUBE2][Simulator]
```

`XCoverage.Clear` lists the same three. **E1 / E2 / E2 Lite appear nowhere** —
so coverage on those emulators is out of reach.

It works on the Simulator. ~~But the Simulator cannot run the real peripherals
(the reference project depends on an I²C LCD, the ADC and timer interrupts), so coverage measured
there describes a program that behaves differently from the real one.~~ Low value;
deferred.

> ⚠️ **The parenthetical claims more than was measured, and one third of it is
> contradicted by this repo** (corrected 2026-08-17).
>
> * **Timer interrupts — the Simulator does run them.** A 2-second Simulator free
>   run took `g_count` from 0 to 4, so the TAU0 interrupt service routine
>   genuinely executed.
> * **ADC — the driver code runs**; [rl78-codegen-verified.md](rl78-codegen-verified.md)
>   carried fourteen family stems on the simulator *"until the generated
>   `R_ADC_Create` was reached"*, with no board involved. What that does **not**
>   show is that the simulator models an analogue conversion *result*.
> * **An external I²C device** is the one part that is straightforwardly right.
>
> The accurate statement is much narrower: *the Simulator does not model analogue
> conversion values or external I²C peripherals*. It plainly does execute
> interrupt service routines and driver code — **which is exactly the code
> coverage would be measured over.**
>
> "Low value; deferred" remains a legitimate call, and it is the reason actually
> operating here. But it is a **judgement, not a block** — so coverage does not
> belong on any "blocked on hardware" list, and could be attempted on the Simulator already in daily use.

## 3. trace — ~~the E2 Lite is not on the supported list~~ 🔴 **withdrawn, both legs were wrong**

> **Re-checked against the CHM 2026-08-17. Neither of the "two independent
> places" says what this section said it said, and the conclusion does not
> follow.** Kept in full below, because the way it failed is worth more than the
> verdict was.

~~Two independent places point at the same conclusion.~~

~~`py_Python_function152.html`~~ (`XTrace.Dump`; the docs for `Trace.Get` say
explicitly that it "provides the same function as debugger.XTrace.Dump"):

```
[IECUBE][IECUBE2][Simulator]
```

`docs/chm/DebugTool-RL78/Output/db_kinou_func4.html`:

```
2.12.1.2 [E1]/[E20]/[EZ Emulator]/[COM Port]

Caution This category appears only when the selected microcontroller
        incorporates the OCD trace function.
```

~~RL78 hardware trace is **E1 / E20 / EZ Emulator / COM Port**, and on top of that
the chip itself must **have an OCD trace unit** (CC-RL's `-OCDTR` link option
reserves the area for it). Two conditions, and the E2 Lite fails the first.~~

### What is actually there

**1. The manual tells you to read `E1` as including the E2 Lite.** Verbatim from
`docs/chm/DebugTool-RL78/Output/db_gaisetsu.html`:

> When the E2 emulator Lite (abbreviated name: E2 Lite) is used, please read
> references to **"E1"** in this manual as also meaning **"E2 Lite"**.

(The same page says it again for the plain E2.) So heading `2.12.1.2
[E1]/[E20]/[EZ Emulator]/[COM Port]` **includes the E2 Lite**, and the sentence
"the E2 Lite fails the first condition" is reading a tag list the manual
explicitly tells you not to read that way.

The corroboration is in the file counts: across the whole RL78 debug manual,
`E2 Lite` appears in **5 files** and `E20` in **51**. The manual systematically
writes `E1` for the family — so **absence from a tag list is not evidence of
absence of support**, anywhere in this document.

**2. The citation was to the wrong page, and the right page undercuts the
argument.** Checked all three:

| Page | Actually is | Tag |
|---|---|---|
| `py_Python_function152.html` | `debugger.XRunBreak.Delete` | `[V850 Simulator][RH850 Simulator]` |
| `py_Python_function157.html` | `debugger.XTrace.Dump` | `[IECUBE][IECUBE2][Simulator]` |
| `py_Python_function135.html` | **`debugger.Trace.Get`** | **none** |

`Trace.Get` carries **no device tag at all** — and §1 of this very document
treats an untagged function as the general path: *"The plain `Timer.Get` /
`Timer.Set` have no device tag, and that path shipped as
`csplus_timer_measure`."* Applying this document's own rule, `Trace.Get` is the
unrestricted entry point, not a synonym inheriting `XTrace`'s restriction. The
"provides the same function as" remark describes what it does, not what it runs on.

### The API is present headlessly — measured 2026-08-17, connecting to nothing

Loading a project through `/ps` and looking at the object model, **without any
`Connect()`**:

```
debugger.*  trace surfaces : SoftwareTrace, SoftwareTraceLPD, Trace, XTrace
debugger.Trace  : Get, GetExecution, GetCommand, Set, Enable, Disable,
                  Start, Stop, Clear, Delete, Information, CreateTraceInformation
debugger.XTrace : DumpExecution, Mode, Start, Stop
```

Two things follow.

**Reachability is not the blocker.** This is the opposite of Program Analyzer,
where the names exist and `GetFunctionList` returns 0 entries forever. Here the
whole surface is there in console mode. That does not mean `Get` returns data on
a given debug tool — but it does remove the third possible reason for the
"impossible" verdict, after the misread tag list and the wrong citation.

**`SoftwareTrace` and `SoftwareTraceLPD` have never been examined by anyone
here** — not in this document, not in the original Phase 7 plan, not anywhere in
the repo. RL78 software trace is a different mechanism from OCD hardware trace,
so the OCD gate below may not even apply to it. Unexplored, and cheap to explore.

### What is still unknown

**The real gating condition was never asked about**: does the part carry an OCD
trace unit? The RL78 debug manual gates the entire feature on it in four separate
places — *"The trace function is supported only when the selected microcontroller
incorporates the OCD trace function"*, and the trace category *"appears only
when"* it does. So **CS+ itself knows the answer per part**; it is not a property
of the emulator, which is what the withdrawn conclusion above treated it as.
`-OCDTR` reserves the area for it, which is a hint and not an answer.

So trace is **unknown**, not impossible. The "two independent places" framing is
what stopped anyone looking — the appearance of double confirmation, built out of
one misquoted citation and one misread tag.

⚠️ **The obvious next test is not the safe one.** Calling `debugger.Trace.Get(1)`
needs a connected session, and connecting resets the target and may download a
load module, and a session timeout wedges the emulator with no known software
recovery. So this test needs a target that may safely be reset and reflashed.

Two things can be done before ever reaching for hardware, both free:

1. **Find where CS+ records the OCD trace unit per part** — it must know, since
   it shows and hides the trace category on that basis. A device-file or debug-tool
   property answers the whole question with no session at all.
2. **Try it on the Simulator**, which is on the supported tag list for `XTrace`.
   It cannot prove anything about an E2 Lite, but it separates "the API does
   nothing headless" from "this debug tool does not support it" — and that is the
   distinction the Program Analyzer section shows is worth having early.

⚠️ This is the same evidence class that made "the E2 Lite cannot read while
running" look settled for a week, until one project setting overturned it.
Documentation tags are a reason to test, not a substitute for testing.

## 4. call graph — possible, and entirely offline

The original plan said "Program Analyzer". Investigation showed the **Analysis
Tool has no Python API**: everything under `docs/chm/AnalysisTool/` is GUI
panels, and the Call Graph panel can only export through
[File] → [Save Call Graph Data As...]. There is no headless trigger.

> ⚠️ **True of `docs/chm/AnalysisTool/`, and misleading as a general statement**
> (corrected 2026-08-17). The negative is real in the narrow sense — none of the
> 61 files under that folder mentions Python. But **the Python surface exists; it
> is just filed elsewhere.** §5 of this same document, added three days later,
> documents `project.GetFunctionList` / `GetVariableList`, whose official
> `Caution` reads *"This function uses the information displayed in the list of
> functions for program analysis"* — Program Analyzer data, reached through
> `project.*`.
>
> The accurate claim is **"the Python surface exists and returns nothing
> headless"**, which is a different and far more re-testable statement than "there
> is no API". A reader who stops at this paragraph never reaches §5, where the API
> is named and the actual blocker — no analyse tool registered against the
> project — is identified.

But the same documentation notes that it consumes the **cross-reference
information the compiler produces** — and the linker emits that too, straight
into the `.map`:

```
rlink -SHow=Xreference
```

Measured 2026-08-07 on the reference project, 51 translation units:

```
*** Cross Reference List ***

No   Unit Name   Global.Symbol   Location External Infomation
---- ----------- --------------- -------- ---------------------
0020 function
     SECTION=.textf
                 _value_time_init
                                 00003428 0020(00004642:.textf)
                                          0023(00006308:.textf)
```

That is: unit 0020 defines `_value_time_init` at `0x3428`, referenced twice —
once from `0x4642` in its own unit and once from `0x6308` in unit 0023.

**The referencing addresses can be mapped back to symbols.** The `.map`'s Symbol
List gives every symbol's address and size, so which function `0x4642` falls
inside is answerable — which upgrades unit-to-unit into a genuine
**function-to-function** call graph.

Measured (`_change_para_set_item`):

```json
{
  "calls":    ["_value_time_init"],
  "reads":    ["_disp_parameter_change", "_out1_operation_mode",
               "_out2_operation_mode", "_parameter_set_count", "_para_label_count"],
  "calledBy": ["_measure_task"]
}
```

Every entry matches the source. Across the whole project: 511 symbols, 1455
edges, **0 references that could not be attributed**.

### Two limits that must be stated

**① Global symbols only.** Static functions and file-scope variables are not in
the cross-reference list, and calls through function pointers or the vector
table are invisible. So "nothing references this" is a **candidate** for dead
code, not proof of it — an interrupt handler always looks unreferenced, because
the vector table calls it.

**② Changing a link option requires a rebuild.** Measured the hard way: change
only `-SHow` and then run `/bb`, and CS+ **does not relink**. The `.map` on disk
is still the previous one, and the tool reports "this map has no cross reference
list" — on a project that just built successfully. `csplus_call_graph`'s error
message says so.

### Size cost

the reference project's `.map` goes from 1383 lines to 1968 (+42%). It is a text file only, and
does not affect the produced image.

---

## Aside: `ccrl -cref`

CC-RL also has `-cref=<path>`, which emits one `.cref` static-analysis file per
source file — the format the Analysis Tool actually consumes. That route was not
taken, because `-SHow=Xreference`'s data is sufficient and it lands in the
existing `.map`, which `map-parser.ts` already reads. When finer information is
needed (static functions, for instance), `.cref` is the next step.

---

## 5. `project.GetFunctionList` / `GetVariableList` — also Program Analyzer, and unreachable headless

(Added 2026-08-10. the reference RL78 project, built, with full debug information.)

These two APIs look like a shortcut to "list the symbols without parsing the
`.map`", and they carry two things the map does not: a function's **return
type**, and a variable's **type and attributes** (`static` / `volatile`).
`static` is particularly valuable — ~~the expression evaluator cannot see static
variables, so a failure from `csplus_evaluate_expression` or `csplus_observe`
on one looks exactly like a misspelled name.~~

> ⚠️ **"The evaluator cannot see statics" has never been measured** (flagged
> 2026-08-17). A full search across `docs/`, `src/` and the skills returns exactly
> two hits for it: this line, and a comment in `csplus-call-graph.ts` about the
> cross-reference list, which is a different thing. **No debug-session transcript,
> no test and no measurement record ever tried evaluating a static.** It also
> travelled into a commit message as settled fact.
>
> CS+ documents scope-qualified expression forms, so the untested part is
> precisely whether an *unqualified* name is what fails. Until someone tries one,
> this is a hypothesis — and it is the kind that closes off the search: a reader
> who cannot read a variable concludes "static", stops trying names, and never
> finds the real cause (a misspelling, a variable optimised away, or a
> scope-qualified form that would have worked).

**But in `/ps` console mode both return 0 entries, always.** The official note
says "This function uses the information displayed in the list of functions for
program analysis" — the data comes from **Program Analyzer**, not the linker.

Four probes into why:

| Probe | Result |
|---|---|
| `ProgramAnalyzeToolManager.Instance` | **An instance exists** (unlike Code Generator, where the plug-in was never created) |
| `mgr.CurrentProject` | Present, and correctly pointing at the project |
| `mgr.CurrentAnalyzeTool` | **`None`** |
| `mgr.GetTool(project)` / `GetAbstractToolBase(project)` | Both `None` |
| `mgr.LoadedAssemblies` | **Empty** |
| `mgr.RefreshAnalyzeDataForFunction(True, False, None, None)` | Returns ok, but **the analysed count is still 0** — there is no tool to analyse with, so it spins on nothing |

So the blocker is not "analysis was never triggered"; it is that **no analysis
tool was ever registered against the project**. `AddFactory` is never called,
`SetToolToProject` needs a Guid nobody has registered, and the neighbouring
methods (`ShowToolProperty`, `UpdateSharedProperties`) take a `FormMain`
directly. ~~Making it work would mean rebuilding the whole factory chain — far
deeper than Code Generator's "add one `DeviceTC.LoadDevices()` call", and likely
to run into GUI-only parts.~~

> ⚠️ **The four probes are measured; the depth estimate is not** (separated
> 2026-08-17). What the table above establishes is that **no analyse tool is
> registered** — that part is solid. What follows it is an unattempted guess:
> nothing records a call to `AddFactory`, a search for where the GUI registers the
> Guid, or an attempt to load an analyser assembly (`LoadedAssemblies` is empty
> because **nobody tried loading one**).
>
> It is also, word for word, the reasoning CLAUDE.md §1.2 records as having been
> wrong about the Code Generator — *"The earlier conclusion … was wrong. The entry
> point was always there"* — stated here **with that very fix as the yardstick for
> how much deeper this would be.** DMAC stayed marked "genuinely stuck" for weeks
> on the same shape.

**Conclusion: not doing it** — a scoping decision, not a demonstration that it cannot be done. A `csplus_list_symbols` wrapper was written and
then removed once it was measured returning 0 entries every time — a tool that
always returns an empty list only wastes 20 seconds and misleads.

The need itself still stands, and the two existing tools cover it (their data
comes from the **linker**, not the analyser):

| What you want | Use |
|---|---|
| Which functions this build has, and who calls whom | `csplus_call_graph` (rlink's cross reference) |
| A symbol's address and size | `csplus_map_analysis` (the `.map`; needs `-SHow=SYmbol,Total_size`) |
| A variable's type | `csplus_evaluate_expression` in a debug session (`includeTypeInfo`) |

The only thing genuinely out of reach is the `static` attribute. ~~The practical
substitute: when a read fails and the spelling is definitely right, assume it is
static and read it with `csplus_read_memory` using the address from the `.map`.~~

> ⚠️ **That recipe stacks two untested steps, and this document contradicts the
> second one itself** (withdrawn 2026-08-17).
>
> 1. It inherits the unmeasured premise above — that a failed evaluate implies
>    `static`.
> 2. It then assumes file-scope statics **appear in the `.map` symbol list**, when
>    §4 of this same document says the opposite: *"Static functions and file-scope
>    variables are not in the cross-reference list."* Nothing in
>    `src/core/map-parser.ts` distinguishes local from global symbols, and no
>    measurement anywhere shows a file-scope static resolved out of a `.map`.
>
> Followed as written, it dead-ends when the symbol is not there — or, worse,
> lands on the nearest preceding symbol's address and returns **a plausible number
> with no error**, which is this project's most expensive failure shape.
>
> What to do instead, until someone measures it: **try the name again with a
> scope-qualified form**, and treat "it must be static" as the last hypothesis
> rather than the first.
