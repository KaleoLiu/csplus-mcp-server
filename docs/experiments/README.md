# experiments/

Project trees kept as the **record of one measurement**, not as test fixtures.
Nothing in `tests/` loads them, and nothing should: a test that depends on a
property an experiment happens to have will break the first time someone re-runs
the experiment.

## `codegen-probe/`

A copy of the RL78/G13 tutorial project with a marker string planted **inside**
and **outside** the user-code region of all 12 generated files, used to answer
what Code Generator preserves. `_mcp-baseline.json` records the planted strings.

Result, measured 2026-08-04 in `Merge` mode:

```
all 12 generated files rewritten (including .h headers and r_main.c)
inside  the markers   12/12 survived
outside the markers    0/12 survived
```

And 2026-08-05, the same file switched to `Overwrite`:

```
MARKER_INSIDE_USER_REGION    0 occurrences
MARKER_OUTSIDE_ANY_REGION    0 occurrences
```

That second result is why `csplus_generate_code` refuses to run in `Overwrite`
mode without `allowOverwriteMode: true`. See the `csplus-codegen` skill.

Nine of these files are byte-identical to their `fixtures/sample-project/`
counterparts; only the 12 marked generated files and the baseline are the
experiment. They are kept whole so the run can be repeated as-is.
