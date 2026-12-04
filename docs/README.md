# docs/

Three kinds of document: **reference** (what CS+ can be made to do),
**measurement records** (what we actually measured), and **investigations**
(the routes that failed, kept on purpose).

Every measurement record names its date and its hardware, because a conclusion
only holds for that combination.

---

## Reference

| File | Contents |
|---|---|
| [`CS+-capabilities.md`](CS+-capabilities.md) | **The ground truth.** CS+'s three automation surfaces, the 27 socket commands, the command-line spec. Every design decision here rests on it |
| [`codegen-trigger-conclusion.md`](codegen-trigger-conclusion.md) | How Code Generator is triggered headlessly, the mandatory safety gate, and what generation does |
| [`dynamic-analysis-feasibility.md`](dynamic-analysis-feasibility.md) | What dynamic information is and is not reachable headlessly. **Why there is no trace / coverage / performance tool, and why a symbol list is always empty** |
| [`data/peripheral-schema-RL78G13.json`](data/peripheral-schema-RL78G13.json) | Names and value ranges for RL78/G13 peripheral settings, cross-referenced from the sample project and the DLL resources. **Incomplete** |

## Measurement records

| File | Subject |
|---|---|
| [`build-diagnostics-limits.md`](build-diagnostics-limits.md) | `/bcb` failures, ROM overflow, multi-error parsing, message-code coverage |
| [`pu4-mystery-resolved.md`](pu4-mystery-resolved.md) | Why one `PU4` line disappeared. **Read this one first** |
| [`peripheral-schema-investigation.md`](peripheral-schema-investigation.md) | How the peripheral setting names and ranges were derived, and which routes failed |

## Investigations

Four routes were tried for triggering Code Generator headlessly, and one worked.
The three that failed are kept so nobody walks them again.

| File | Outcome |
|---|---|
| [`codegen-trigger-engine-route.md`](codegen-trigger-engine-route.md) | ✅ **Succeeded** — the one that found the root cause |
| [`dead-ends/`](dead-ends/) | The three failed routes, the wrong PU4 conclusion, and a superseded protocol audit. Its README explains the rule: everything in there ends on a verdict that no longer holds |

---

## `chm/`

Official documentation extracted from the CS+ installation's CHM files with
`hh.exe -decompile`. `scripts/extract-messages.mjs` turns it into
`src/data/messages.json`.

**Not needed at run time** — the server only reads the already-generated
`src/data/messages.json`. Re-extract only after a CS+ upgrade, when the message
catalogue has to be rebuilt:

```bash
npm run data:messages
```

The source is licensed Renesas material, so it is not in this repository. To
produce it yourself, the CHM files are under `<CS+ install>\CC\Doc\`.
