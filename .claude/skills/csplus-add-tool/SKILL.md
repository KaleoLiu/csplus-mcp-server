---
name: csplus-add-tool
description: >-
  Add a new MCP tool to this server, or change an existing tool's IronPython script body. Covers the file layout the registry requires, the definition/createHandler contract, and the rules a /ps script body must follow -- it is IronPython 2.7, it must return JSON-serialisable values, and .NET objects have to be converted explicitly.
---

⚠️ Two structural constraints that fail **silently** if broken:

- `ToolRegistry` scans `dist/tools/<category>/*.js` **one level deep only**
  (`src/server/tool-registry.ts:15-35`). A tool in a nested folder is never
  imported, and nothing logs it. Shared helpers must NOT live in a category
  folder either -- anything there exporting `definition` + `createHandler` is
  registered as a tool.
- `dist/` is only cleaned by `npm run clean` (wired to `prebuild`). Deleting or
  renaming a tool without a clean build leaves the old `.js` in `dist/`, and the
  registry keeps serving it.

Two things to update alongside the file itself:

- `definition.category` **must equal the folder name**. The registry derives the
  category from the directory and never reads the field, so a mismatch is
  invisible at run time -- `tests/contracts/tool-schemas.test.ts` now asserts it instead.
- The tool table in **CLAUDE.md §2** is the single source of truth for the tool
  list. README and INSTALL restate the count and have drifted before; if you add
  a tool, fix all three.

---

## 3. Writing a new tool

Each tool file exports `definition` and `createHandler` and lives in
`src/tools/<category>/`. `ToolRegistry` discovers and registers it
automatically by scanning `dist/tools/*/*.js`.

The IronPython body goes in `src/scripts/`, not inline in the tool file.

```ts
export const definition: ToolDefinition = {
    name: "csplus_xxx",
    description: "...",
    inputSchema: { projectPath: z.string().describe("...") },
    category: "project",
    annotations: { title: "...", readOnlyHint: true },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);
    return async (args) => {
        const outcome = await runner.run<Shape>({
            projectPath: args.projectPath as string,
            body: BODY,
        });
        if (!outcome.ok) return errorResult(outcome.error ?? "(no traceback)");
        return jsonResult(outcome.data);
    };
}
```

### Rules for a script body

- It is the body of `def __main(ARGS):` and **must `return` a JSON-serialisable
  value**
- Read arguments from the `ARGS` dict. `ScriptRunner` handles the ASCII
  escaping, so CJK paths are safe
- .NET objects cannot be serialised directly — convert with `str()` / `list()`
- If you are unsure an API exists, wrap it in `try/except` and return `None`
  rather than letting the whole script die
- Do not `print` in the body. CS+ prints things of its own, and only what is
  between the markers is parsed

⚠️ A serialisation failure happens **outside** the per-command `try/except` in
the daemon's command loop, so it used to surface as a timeout with no reply and
no error. That is why every value returned from a script op must be converted
explicitly — `int()`, `str()` — rather than handed over as a .NET object and
hoped for.

### Porting an operation to another channel: read three things, not one

⚠️ **Measured the expensive way, 2026-09-23.** Moving the debug operations from
the socket to the script channel produced eight defects, and the three worst had
their rule already written down within arm's reach:

- `download()` was given no reset, though the reason one is needed had been
  measured the day before and written down
- `skipAllBreakpoints` ignored the `False` that `Breakpoint.Enable`/`Disable`
  return on refusal — while `breakpointControl`, **fifty lines away in the same
  file**, does it correctly
- `suspend()` lost the guard for a race this project has hit twice

The port read each method and reimplemented it faithfully. That was the mistake:
**what makes these methods correct is mostly not inside them.** It is in a skill
section, in the sibling function that already does the closest thing, or in a
comment at the call site.

So before reimplementing an operation, read the method, the section of this
skill set that covers it, **and the nearest sibling that already does something
similar**. Where the sibling has a guard yours does not, that difference is
either a finding or a decision worth writing down — never an accident.

And do not state a mechanism you have not tested. A comment claiming
`debugger.Stop()` is a no-op on an already-halted target was written as fact,
never measured, and had real logic leaning on it. To a later reader an asserted
mechanism and a measured one look identical.

---
