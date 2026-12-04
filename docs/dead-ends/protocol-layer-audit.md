# Protocol Layer Audit

> ✅ **All fully fixed (as of 2026-08-05). This document is a historical record, not a to-do list.**
> All four high-severity findings have been addressed in the code and re-verified: `csplus_list_user_code_regions`'s
> unguarded `readFileSync`, `csplus_peripheral_settings`'s "can only be triggered from the GUI" description,
> `csplus_write_memory`'s unbounded writes, `csplus_get_build_options`'s duplicated output.
> The two moderate-severity stale comments (`peripheral-config.ts`, `codegen-guard.ts`) have also been corrected.
>
> Also: the audit counted **31 tools** at the time; there are 45 now — the test numbers in this document are likewise from that time.
> The handoff instructions to other worker agents in this document ("leave this file alone per the task instructions," etc.) are no longer meaningful.

Audit date: 2026-08-04. Scope: `src/tools/**/*.ts` (31 tools) and its directly-dependent schema/handler code.
Pure static reading; CS+ was never launched. Method: for each tool, compared the `inputSchema` against `args.` accesses in the handler,
`annotations` against actual side effects, behavior under the three input conditions of missing project/missing session/bad path, and whether output size is bounded,
and searched for whether the already-disproven claim "Code Generator can only be triggered from the GUI" still lingers in any description string.

**Conclusion up front**: the protocol layer itself is well-disciplined — almost every `readOnlyHint`/`destructiveHint` comes with a comment explaining why
it's marked that way, and a missing project path returns a clean `errorResult`. The issues actually worth fixing fall into four categories: one concrete uncaught exception,
one tool description so stale it contradicts itself, one write operation missing an upper bound, and one response with no size limit. Listed below from high to low.

---

## High

| File:line | Problem | Recommendation |
|---|---|---|
| `src/tools/codegen/csplus-list-user-code-regions.ts:55-59` | `readFileSync(projectPath, "utf-8")` has no `existsSync` check and isn't wrapped in `try/catch`. `projectPath` is an optional parameter, and it's easy for the caller to pass a mistyped or stale path (`filePath` itself remains valid, so the earlier `existsSync(abs)` check doesn't catch this). Once `projectPath` can't be read, `readFileSync` throws synchronously, escapes this async handler, and is finally caught by the MCP SDK's top-level `catch` (`node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js:135`), which returns the raw `ENOENT: ...` message rather than this tool's own carefully-written actionable message like "not found"/"reference folder not found." The same directory's `csplus-check-generated-code.ts:54-59` does wrap the equivalent `readGenerateMode(readFileSync(projectPath, ...))` call in `try/catch` (falling back to `readGenerateMode("")` on a read failure), which shows the missing wrap here is an oversight, not intentional design. | Add an `existsSync(projectPath)` check before line 55, or wrap the whole block in `try/catch`, matching the pattern in `csplus-check-generated-code.ts`. |
| `src/tools/codegen/csplus-peripheral-settings.ts:20-21` | The description reads: `"Read-only -- changing these values would be pointless because regenerating the sources can only be done in the CS+ GUI."` This claim has already been contradicted by `csplus-generate-code.ts`, in the same `codegen/` directory — that tool's description explicitly says `"Run the CS+ Code Generator headlessly"`, and `../codegen-trigger-conclusion.md` also documents the headless-trigger approach (2026-08-04). This is not harmless stale wording: a model reading this sentence will conclude "changing the settings is pointless," and therefore won't suggest the "change the settings, then call csplus_generate_code" combination that is now entirely viable. | Leaving this file alone per the task instructions (assigned to another worker); ask that worker to rewrite it to match `csplus-generate-code.ts`'s account, or simply delete this causal claim and keep only "this is read-only." |
| `src/tools/debug/csplus-write-memory.ts:16-21` | `data` (the hex string to write) has no length limit at all. Compare `csplus-read-memory.ts:15`: `length: z.number().int().positive().max(4096)` explicitly sets an upper bound; the write side, however, lets the caller stuff in a hex string of arbitrary length in one call, sent straight through the 61246 socket into `WriteMemory` (`src/core/debug-session.ts:217-225`, which likewise has no downstream length check). Writing is the most dangerous class of operation in this project (programming flash, overwriting RAM); the bounds on the read and write sides should be symmetric. | Add an upper bound such as `.max(8192)` (corresponding to 4096 bytes = 8192 hex characters), matching the read side. |
| `src/tools/build/csplus-get-build-options.ts:57-62` | `jsonResult({ ..., steps: bol.steps, ... })` dumps `BolResult.steps` back out unmodified. Every `BuildStep` (`src/core/bol-parser.ts:21-43`) carries the full `args: string[]` (the tokenized complete command line), `includePaths`, and `defines` — one entry per source file. Once a project has enough files (one or two hundred .c files is common), this array repeats the same include-path/macro list hundreds of times over; the JSON response can easily reach MB scale, and there's no topN/truncation mechanism at all (compare the same codebase's `csplus-map-analysis.ts`, which uses `topN`, and `csplus-check-syntax`, which returns only diagnostics and not the raw args). | At minimum, provide a condensed mode that returns "just the unique include/macro list + a compact per-file summary," or add a `maxSteps`/truncation with a note that it was truncated. |

## Medium

| File:line | Problem | Recommendation |
|---|---|---|
| `src/core/build-output-parser.ts:285-291` (`formatBuildReport`, used by `csplus-build.ts`) | `for (const d of outcome.diagnostics) lines.push(...)` has no count limit. CLAUDE.md's own "common pitfalls" table already mentions "old projects' build output blowing up in length"; a build that triggers a large batch of warnings at once (e.g. a stale include path causing a whole batch of duplicated macro warnings) produces a plain-text response of hundreds to thousands of lines, with no folding or truncation. | Above some threshold (e.g. 200 diagnostics), list only the first N + `"...and N more"`; the full list can still be obtained via `rawOutput` or a separate tool. |
| `src/tools/build/csplus-export-compile-commands.ts:104` | `await writeFile(outputPath, ...)` doesn't check `existsSync(outputPath)` first. `outputPath` is a user-controlled parameter; if it points at an existing file (whether intentionally or not — e.g. a typo pointing at some other JSON file in the project) it gets overwritten directly, with no backup and no warning. In the same module group, `csplus-modify-build-settings.ts` and `csplus-change-build-mode.ts` both call `backupProjectFile` before touching `.mtpj`; this tool writes a file with no corresponding protection at all, so `destructiveHint: false` underestimates the risk. | Detect an existing file before overwriting and note "overwrote an existing file" in the response, or at minimum change `destructiveHint` to `true` (the latter is a separate-dimension field, worth considering alongside). |
| `src/core/peripheral-config.ts:15-18` | Comment at the top of the file: `"regenerating the sources from them can only be triggered from the CS+ GUI"` — the same stale claim as `csplus-peripheral-settings.ts:20-21`, except this time it's an internal doc comment rather than a user-visible string. The misled party shifts from a model to a future maintainer. | Leaving this file alone per the task instructions (assigned to another worker); ask that it be updated too, pointing at `../codegen-trigger-conclusion.md`. |
| `src/core/codegen-guard.ts:6-8` | File header comment: `"There is no command-line way to trigger regeneration, so the damage happens later, whenever someone presses \"Generate Code\" in the GUI"`. This same claim has already been disproven by `src/core/codegen-script.ts`'s own header comment ("Headless Code Generator: the bootstrap CS+ skips in console mode..."), and the two files now contradict each other. | Leaving this file alone per the task instructions (assigned to another worker); change it to "there is a headless trigger path — see codegen-script.ts / ../codegen-trigger-conclusion.md." |

## Low

| File:line | Problem | Recommendation |
|---|---|---|
| `src/tools/project/csplus-project-info.ts`, `src/tools/config/csplus-get-build-settings.ts` | Neither has its own `existsSync(projectPath)` check; both rely on the check inside `ScriptRunner.run()` (`src/core/script-runner.ts:154-156`) throwing a `ScriptError`, which is then caught by the outer `catch`. The behavior is correct (`tests/contracts/tool-contracts.test.ts` already covers this scenario), but it's inconsistent with the style in the same directory's `csplus-modify-build-settings.ts` and `csplus-change-build-mode.ts`, which perform their own `existsSync` check first — purely a style issue. | Not urgent; a preliminary check could be added for style consistency, purely for code uniformity, not a functional defect. |
| `src/server/tool-interface.ts:19-25` | `ToolDefinition.annotations` is optional as a whole, and `title` is optional too — at the type level, nothing enforces "every tool must have annotations.title." Currently all 31 tools carry one, but the type system doesn't gate on it; it's entirely down to manual discipline. `tests/contracts/tool-schemas.test.ts` has already added this check at the test layer. | Consider making `annotations` and `annotations.title` required, so the type system — rather than convention — guarantees it. |
| `src/utils/address.ts:13-18` (`resolveAddress`) | Hex/decimal address strings have no upper-bound check (RL78's addressing space is 20-bit; in practice it won't exceed roughly `0xFFFFF`); numeric addresses are currently trusted entirely from the caller. The current downstream consequence is just CS+ itself returning an error — not a genuine safety issue — noted as an observation. | Optional: add a reasonable upper bound (e.g. `0xFFFFFF`) and return a clearer error early, rather than waiting for CS+'s debug tool to respond. |

---

## Checked, no issues found

- All 31 tools' `inputSchema` fields correspond one-to-one with `args.` accesses in their handlers; no gap of "declared but unused" or "used but undeclared."
- Almost every "debatable" `readOnlyHint`/`destructiveHint` judgment comes with an inline comment explaining the reasoning (`csplus-change-build-mode.ts`, `csplus-get-build-settings.ts`, `csplus-debug-start.ts`, `csplus-debug-control.ts`, etc.), showing this layer has already been through a manual review pass, with the markings matching actual side effects.
- `csplus_read_memory`'s `length` cap (4096) and `csplus_map_analysis`'s `topN` (cap 100) are "bounded output" patterns already in use in this project and worth reusing elsewhere.
- Under the three scenarios of missing project/missing session/nonexistent path, apart from the one instance of `csplus-list-user-code-regions.ts` listed above, every other tool returns a clean `errorResult`; no other uncaught exceptions were found.

---

## Tests

`tests/contracts/tool-schemas.test.ts` (new): imports `definition` directly from `src/tools/**/*.ts` (no need to `npm run build` first),
mechanically checking what `tests/contracts/tool-contracts.test.ts` doesn't yet cover:
that names match `^csplus_[a-z_]+$` (the original test only verified the `^csplus_` prefix), that `category` is one of the seven known categories,
that the `annotations` object exists and has a `title`, that `readOnlyHint` is an explicit boolean, and that every schema field has a non-empty `.describe()`.
What `tests/contracts/tool-contracts.test.ts` itself already covers — name uniqueness, descriptions of 40+ characters, actual error-path behavior — was not reimplemented.

`npx vitest run`: 12 test files, 379 tests, all passing (including the newly added 188 mechanical schema assertions).
