# dead-ends/

~~**Every document in this directory ends on a verdict that no longer holds.**~~
**Most do.** They are kept deliberately: four routes were tried for triggering
Code Generator headlessly and only one worked; the three that failed are here so
nobody walks them again.

> 🔴 **Both halves of the old banner fail on cases in the table below**
> (corrected 2026-08-17), and a blanket rule stated once at the top is exactly
> what stops a reader checking the individual file.
>
> **"Every verdict no longer holds" is wrong.** `protocol-layer-audit.md`'s
> verdicts held and were acted on — all four High and both Medium findings are
> fixed in the current source, and its **three Low findings are still open and
> still accurate**. Reading the banner, you would skip them.
>
> **"The reasoning in each is still sound" is also wrong**, and it is the more
> expensive half, because it discourages re-examining *why* a route was
> abandoned. Two of these were abandoned on reasoning that did not hold:
> `pu4-mystery-template-investigation.md` inferred "`Operation` cannot matter"
> from a branch that merely did not test it, and
> `codegen-trigger-needrefresh-route.md` parked the lead that eventually worked on
> two hurdles that were both later dissolved (see its inline notes).
>
> **Read the file, not the banner.** Where a verdict was overturned, the
> individual file now says so at the point of the claim.

That is also why this directory exists rather than a banner on each file: the
rule is stated once, here, and applies to everything below it.

| File | What it was, and what superseded it |
|---|---|
| [`codegen-trigger-gui-route.md`](codegen-trigger-gui-route.md) | Driving the GUI with MSAA / menus / accelerators, as a fallback. Never needed. Its verdict on *which GUI technique* is best is still internally correct |
| [`codegen-trigger-needrefresh-route.md`](codegen-trigger-needrefresh-route.md) | ❌ Ruled out with assembly-level evidence. Its closing line — "triggering generation still needs a human to press the button" — was overtaken the same night by [`../codegen-trigger-conclusion.md`](../codegen-trigger-conclusion.md) |
| [`codegen-trigger-direct-route.md`](codegen-trigger-direct-route.md) | ❌ A standalone host; blocked at the static service layer |
| [`pu4-mystery-template-investigation.md`](pu4-mystery-template-investigation.md) | ❌ The static-decompilation route. **Its conclusion is wrong.** Kept because [`../pu4-mystery-resolved.md`](../pu4-mystery-resolved.md) explains exactly how it went wrong |
| [`protocol-layer-audit.md`](protocol-layer-audit.md) | An audit of 31 tools (there are now **48**). All four of its high-severity findings were fixed in 2026-08-05, and both Medium ones; it reads like a to-do list and is mostly not one. ⚠️ **Its three Low findings are still open and still accurate** — this is the one file here whose verdicts held |

The successful route's working notes are **not** here — they are
[`../codegen-trigger-engine-route.md`](../codegen-trigger-engine-route.md), one
level up. That file also predates the run that proved it, so its final section
is stale, but the route itself shipped.
