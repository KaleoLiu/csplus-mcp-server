# Build Diagnostics Limits

Verification date: 2026-08-05.
Everything was run against **copies** of `sample-project` / the minimal bench project (in scratchpad); the `fixtures/` originals were untouched.
CS+ 9.16.00.09, always going through the actual handlers of `csplus_build` / `csplus_check_syntax` / `csplus_explain_error`
(invoked directly via `run-tool.mjs`), not a hand-written script simulation.

The conclusion up front: **all five items passed verification, the parser found no new defects**.
`build-output-parser.ts`'s existing `[EWMF]\d{7}` rule already groups codes starting with `F` together with `E`,
so the ROM-overflow code `F0563100` parsed correctly without any code changes.
What was added is **regression tests** (locking in the four output shapes verified this round), not a fix.

---

## 1. `/bcb` (clean then build) Failure Path

Only the success case had been run previously. In the user code section of `r_main.c` (not somewhere outside Code Generator
protection — `main.c` itself is actually **not registered with the project**, so editing it wouldn't get compiled; this was an
incidental discovery this round, see the note below), a line `int deliberate_syntax_error = ;` was inserted, and `/bcb` was
run via `csplus_build({ clean: true })`.

**Output** (the final report from `csplus_build`, actually returned by the MCP tool):

```
Build FAILED
Projects: 0 succeeded, 1 failed
Diagnostics: 2 error(s), 0 warning(s) (1 licence notice(s) suppressed)
Note: project was created with an older compiler; CS+ migrated its options in memory (the .mtpj file is not modified).
  [RL78_G13_Tutorial_Basic_Operation_CC / DefaultBuild] errors=2 warnings=1

--- Diagnostics ---
r_main.c:63: error E0520268: Declaration may not appear after executable statement in block
r_main.c:63: error E0520029: Expected an expression

Action: clean-build  Build mode: DefaultBuild  Duration: 6829ms
Artifacts written by this build: (none)
```

**Verdict**: `ExitCode` is 0 (confirmed by having `capture.mjs` print `result.exitCode` directly),
yet `success` is correctly judged `false` — this comes from parsing stdout (`Build ended(Error:2, ...)`)
**plus** the double-confirmation that `DefaultBuild\*.abs` is absent, in line with CLAUDE.md §1.1.
Both diagnostics carry the correct file name and line number. The report is not misleading: it never prints the word
"success", and `Artifacts written by this build: (none)` explicitly states there are no artifacts. **Pass.**

**Note (incidental discovery, not a defect)**: although `main.c` exists in `fixtures/sample-project`,
`.mtpj`'s `<Files>` only registers `r_main.c` — `main.c` is not in the compile list.
Editing it has no effect on the build result at all (this led to a false "build succeeded" reading on the first attempt;
switching to `r_main.c` was what actually exercised the failure path).
This is a pitfall in the test methodology, not a defect in the MCP program.

---

## 2. ROM Overflow Link Error

Two 32000-byte `const unsigned char` arrays were placed in `r_main.c`'s user code section
(R5F100LE only has 64 KB of flash; the two together already total 62.5 KB, which is bound to overflow once the existing
code is added).

The first attempt used a single `[70000]` array — **it never reached the link stage**, CC-RL blocked it at compile time
already:

```
r_main.c(50):E0520095:Array is too large
```

This is a compile error, not the link error this item was meant to verify; switching to two 32000-byte arrays let both
objects compile successfully, and it only blew up at the link stage.

**Linker output** (`capture.mjs` printing the raw stdout of `CsCli.run()` directly, verbatim):

```
[Information]Build Tool
------ Start build(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Information]Build Tool
>r_main.c r_systeminit.c r_cg_cgc.c r_cg_cgc_user.c r_cg_port.c r_cg_port_user.c r_cg_timer.c r_cg_timer_user.c

[Warning]Build Tool
W0511186:The evaluation period for the option "-Odefault" of CC-RL V1 is valid for the remaining 59 days. After that, it will be implicitly changed to "-Olite". Please consider purchasing the product to continue using "-Odefault".

[Information]Build Tool
>cstart.asm stkinit.asm

[Information]Build Tool
>DefaultBuild\RL78_G13_Tutorial_Basic_Operation_CC.abs DefaultBuild\RL78_G13_Tutorial_Basic_Operation_CC.mot

[Warning]Build Tool
W0561018:The evaluation period of CC-RL V1 is valid for the remaining 59 days. After that, functional limit will be applied. Please consider purchasing the product.

[Warning]Build Tool
W0561120:Section address is not assigned to ".const"

[Error]Build Tool
F0563100:Section address overflow out of range : ".const"

[Information]Build Tool
Renesas Optimizing Linker Abort

[Error]Build Tool
------ Build ended(Error:1, Warning:3)(RL78_G13_Tutorial_Basic_Operation_CC, DefaultBuild) ------

[Error]Build Tool
========== Ended(Success:0 Projects, Failed:1 Projects)(Wednesday, August 5, 2026 8:59:56 AM) ==========
```

**Verdict**: `F0563100` has no file name/line number — the message code starts with `F` (fatal),
and `build-output-parser.ts`'s `DIAGNOSTIC_BARE` regex already groups all four `[EWMF]` prefixes together,
so the parsed `Diagnostic` correctly **omits** the `file`/`line` keys (no fabricated location).
The link failure is also accompanied, in the same section, by a `W0561120` warning ("Section address is not assigned"),
which is not licensing noise — both are listed in full, neither was swallowed by mistake. `.abs`/`.mot` do not exist.
**Pass, no code changes needed.**
Added a regression test in `tests/build-output-parser.test.ts`
(`reports a ROM overflow (F-code fatal) link error with no file or line`).

---

## 3. Multiple Simultaneous Errors

Five different errors were placed in `r_main.c`'s global user code section, and a sixth in `r_cg_port_user.c`'s
global user code section (across files):

| # | File:line | Message code | Error content |
|---|---|---|---|
| 1 | r_main.c:50 | E0520020 | undeclared identifier |
| 2 | r_main.c:51 | E0520029 | syntax error (`= ;`) |
| 3 | r_main.c:52 | E0520020 | undeclared type |
| 4 | r_main.c:53 | E0520118 | void function returning a value |
| 5 | r_main.c:54 | E0520100 | duplicate parameter name |
| 6 | r_cg_port_user.c:48 | E0520020 | undeclared identifier (a different file) |

**Output** (the `csplus_build` report):

```
Build FAILED
Projects: 0 succeeded, 1 failed
Diagnostics: 6 error(s), 0 warning(s) (1 licence notice(s) suppressed)
  [RL78_G13_Tutorial_Basic_Operation_CC / DefaultBuild] errors=6 warnings=1

--- Diagnostics ---
r_main.c:50: error E0520020: Identifier "undeclared_symbol_multi_test" is undefined
r_main.c:51: error E0520029: Expected an expression
r_main.c:52: error E0520020: Identifier "undeclared_type_multi_test" is undefined
r_main.c:53: error E0520118: A void function may not return a value
r_main.c:54: error E0520100: Duplicate parameter name
r_cg_port_user.c:48: error E0520020: Identifier "another_undeclared_symbol_multi_test" is undefined
```

**Verdict**: all 6 are listed, none missing, in the same order as the raw output, and both file names are correctly
attributed to their respective diagnostics.
CS+'s own `Build ended(Error:6, Warning:1)` summary matches the length of the `diagnostics` array (6).
**Pass, no code changes needed.** Added a regression test
(`reports every error from multiple simultaneous errors across two files, none swallowed`),
one of whose assertions is `summaries[0].errors === diagnostics.filter(error).length`.

---

## 4. `csplus_check_syntax` Run Across Every Source File in Both Fixtures

`sample-project` (12 `.c`/`.asm` files, including all `r_cg_*`) and the minimal bench project (4 files) were both run,
plus an additional 6 `.h` files (`iodefine.h`, etc.) were tested to confirm atypical input doesn't cause abnormal tool
behavior.

```
=== sample-project (12 files) ===
Syntax check PASSED
Files: 12   Errors: 0   Warnings: 0
  cstart.asm: ok  hdwinit.asm: ok  main.c: ok
  r_cg_cgc.c: ok  r_cg_cgc_user.c: ok  r_cg_port.c: ok  r_cg_port_user.c: ok
  r_cg_timer.c: ok  r_cg_timer_user.c: ok  r_main.c: ok  r_systeminit.c: ok

=== minimal bench project (4 files) ===
Syntax check PASSED
Files: 4   Errors: 0   Warnings: 0
  cstart.asm: ok  hdwinit.asm: ok  main.c: ok  stkinit.asm: ok

=== Additional: 6 header files (.h) ===
Syntax check PASSED
Files: 6   Errors: 0   Warnings: 0
  iodefine.h: ok  r_cg_cgc.h: ok  r_cg_port.h: ok
  r_cg_timer.h: ok  r_cg_macrodriver.h: ok  r_cg_userdefine.h: ok
```

The same syntax error from item 1 was also inserted into `r_main.c`, and `csplus_check_syntax` was run on it alone,
to confirm the failure path (not just the all-green path) is also correct:

```
Syntax check FAILED
Files: 1   Errors: 2   Warnings: 0
  r_main.c:
    63: error E0520268: Declaration may not appear after executable statement in block
    63: error E0520029: Expected an expression
```

**Verdict**: across every source file in both fixtures, plus the header files and the artificial failure path,
`csplus_check_syntax` made no misjudgment, crash, or hang. Even though `main.c` isn't registered in the project,
`stepForFile()`'s fallback (`candidates[0]`) still lets it be checked, without throwing an exception.
**No abnormal behavior found.**

---

## 5. Message Code Catalogue Coverage

The 14 message codes that **actually appeared** during this round of testing were collected (including
link/assembly/command-line errors from existing tests), and all fed to `csplus_explain_error`:

```
W0511186 W0561018 E0520268 E0520029 E0520095 W0561120 F0563100
E0520020 E0520118 E0520100 E0562310 E0550249 E0218002 E0218001
```

None of the returned results had an `unknown` field — **14/14 all hit the catalogue** (`catalogueEntries: 3822`).
A few representative excerpts:

```json
{
  "code": "F0563100",
  "severity": "fatal",
  "origin": "CC-RL",
  "message": "Section address overflow out of range : \" section \"",
  "explanation": "The address of section exceeded the area available.",
  "action": "Change the address specified by the start option. For details of the address space, see the user's manual of the device."
},
{
  "code": "E0520020",
  "severity": "error",
  "origin": "CC-RL",
  "message": "Identifier \" character string \" is undefined.",
  "explanation": null,
  "action": "The iodefine.h file is generated when a project is created in an integrated development environment. ..."
}
```

**Verdict**: **no message code came up empty**. ~~5 entries (`E0520268`, `E0520029`, `E0520095`,
`E0520118`, `E0520100`) have `explanation`/`action` as `null`~~, but the `message` itself already states the
error clearly (e.g. "Array is too large." "Duplicate parameter name." — no extra explanation needed) —
judged **usable, not "useless,"** and not added to the to-fill list. **Pass.**

> ⚠️ **The count was low by half** (recounted against `src/data/messages.json`,
> 2026-08-17). Of the 13 codes in this pass that exist in the catalogue,
> **7 have *both* `explanation` and `action` null** — the five named, plus
> `W0511186` and `W0561018` — and **3 more have one of the two null**:
> `E0520020` (no explanation), `E0562310` (no action), `E0550249` (no
> explanation). So **10 of 13**, not 5.
>
> The verdict itself survives: the `message` line does carry the error, and the
> tool is usable. But "5 entries" is what a reader would quote when deciding
> whether the catalogue needs filling, and it makes the gap look half its size.
> Catalogue-wide the picture is starker still: **2072 of 3822 entries have both
> fields null.**

---

## Fix Log

This round **made no changes** to the logic of `build-output-parser.ts` or `cs-cli.ts` — the four new output shapes
(the ROM-overflow `F`-code link error, multi-file multiple errors, the `/bcb` failure path, full-file check_syntax
coverage) were all handled correctly by the existing rules. Changes were limited to:

- `tests/build-output-parser.test.ts`: added two verbatim-captured fixtures, `ROM_OVERFLOW_LINK_ERROR` and
  `MULTIPLE_ERRORS_TWO_FILES`, paired with 2 and 1 regression tests respectively
  (4 new `it` blocks in total; see the test names `reports a ROM overflow` / `reports every error from
  multiple simultaneous errors` etc. in the file).
- `cs-cli.ts`: unchanged (`/bcb`'s behavior is already correctly covered by `buildArgs()`'s existing logic and
  `describeAbnormalExit()`; this round was simply the first time it was exercised with a real failure case).

All 431 tests pass (`npx vitest run`), and both `npm run typecheck` and `npx biome check .` are green.
