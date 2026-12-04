# fixtures/

A real CS+ project. **It is read-only** — copy to a scratch directory to
experiment. Nothing in the code enforces this, and it has been violated before
by hardware sessions: `.gitignore` hides `DefaultBuild/`, `*.bak` and
`QualityReport*.txt`, so a stray in-place edit does not show up in `git status`.

| Directory | Device | What it is for |
|---|---|---|
| `sample-project/` | RL78/G13, R5F100LE | The full example, **with Code Generator output**. Everything that parses generated code, user-code markers, peripheral settings or a `.mtpj` reads this one |

`sample-project/main.c` is **deliberately not registered** in the `.mtpj`. It is
there as a live example of the trap in CLAUDE.md §5: a `.c` sitting in the
folder is not a `.c` in the build. Editing it to produce a compile error does
nothing; edit `r_main.c` instead.

## What is not here

`docs/experiments/codegen-probe/` used to live in this directory. It is not a
fixture — it is the record of one experiment (strings planted inside and outside
the user-code markers, then generated over, to find out what survives). It was
loaded by exactly one assertion, for a property it happened to have rather than
one it was built for, so the assertion now constructs its own precondition and
the experiment lives with the other records.
