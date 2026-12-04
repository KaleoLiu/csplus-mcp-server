# Code Generator Trigger — GUI Route Investigation

Created: 2026-08-04
Prerequisite: an earlier investigation has already ruled out two routes: the "CS+ Python API" and "calling the console-mode plugin command class directly".
This document only covers the approach of **driving the UI on the GUI build (`CubeSuiteW+.exe`)**.

> This investigation **never launched CS+**. All conclusions are marked one of two ways:
> **[MEASURED]** static verification performed against files/assemblies on disk;
> **[INFERRED]** derived from static evidence, but needs a probe run against a live CS+ to confirm.
> The probe scripts are all written; see §6.

---

## 0. Conclusion First

| Route | Verdict | Reason |
|---|---|---|
| 1. Win32 menu + `WM_COMMAND` | ⚠️ ~~❌ **Dead end**~~ **inferred, never probed** | CS+'s main menu is a self-drawn Infragistics `UltraToolbarsManager`; there is no `HMENU`, so there's no command ID to send. **§2.2 marks this same claim `[INFERRED, provable by probe]` and the one-line probe that would print `GetMenu`'s return was never run.** The evidence is that `Ide.dll` references Infragistics assemblies and the customize dialog looks like theirs — consistent with the conclusion, and also consistent with a real menu bar existing alongside |
| 2. Keyboard shortcut | 🟡 **Possible, but requires a one-time manual setup** | CS+ has a Customize Keyboard dialog; but Generate Code **has no default shortcut**, and shortcut settings live in a BinaryFormatter binary file, not well suited to programmatic edits |
| 3. **MSAA / IAccessible** | ✅ **Most promising — the static evidence is strong, and it has never actually been tried** | Infragistics's `ToolBase` / `MenuItemBase` / `UltraTreeNode` all implement `AccessibleObject` and **override `DoDefaultAction`**; the scripts previously named `msaa-probe.ps1` / `msaa2.ps1` actually do only Win32 enumeration in one case and UIA in the other — neither ever touched oleacc (§4.2) |
| 4. Infragistics dedicated automation assembly | ❌ **Does not exist** | The install directory has no `*.TestAutomation.*` / `*.Automation.*` assembly at all |
| 5. Coordinate click | 🟢 **Usable as a fallback, and coordinates don't need to be hardcoded** | `IAccessible::accLocation` directly returns the button's screen rectangle → the coordinates are **computed**; success is verified via the mtime of generated files |

**Recommended order: 3 → (only if 3 fails) 5 → (only if both fail) 2.**

---

## 1. Where exactly is the target button

### 1.1 UI location [MEASURED]

`Generate Code` is **not in the main menu, nor on the main toolbar** — it's the **first button on the "Peripheral Functions" panel's own toolbar**.

Source: `docs/chm/CodeGenerator/Output/cg_P_PeripheralFunctions.html`:

```
[How to open]
- On the Project Tree panel, double-click
  [<Project> (Project)] >> [Code Generator (Design Tool)] >> [Peripheral Functions]
- Select that node and press [Enter]
- From the [View] menu >> [Code Generator 2], select [Peripheral Functions]

(1) Toolbar
  First button: Outputs the source code (device driver program) to ...
```

> ⚠️ **If the panel isn't open, the button doesn't exist in any UI tree at all.**
> ~~This is very likely one of the real reasons the earlier UIA scan "only saw 13 elements" —
> the panel simply wasn't open at scan time, so naturally the toolbar button couldn't be found.~~
>
> 🔴 **Untested** (flagged 2026-08-17). This is a story that fits the negative
> result, and **this document recommends the exact comparison that would check
> it — run the probe twice, panel closed and panel open — which was never run.**
> §4.3 then builds on it, offering three further untested reasons UIA might miss
> the tree. The premise is plausible; nothing under it has been measured.

### 1.2 Plugin declaration [MEASURED]

`C:\Program Files (x86)\Renesas Electronics\CS+\CC\Plugins\CodePart2\CubeSuitePlugin\CubeSuitePlugin.addin`

```xml
<ExtensionPath name=".../WorkBench/Views/MacroView/ToolBar/Standard">
  <ToolbarItem id="GenerateCode"
               icon="Icons_GenerateCode"
               key="CodePart2_GenerateCode"
               label="CubeSuitePlugin_Views_MacroView_Toolbar_GenerateCode"
               tooltip="CubeSuitePlugin_Views_MacroView_Toolbar_GenerateCode_Tip"
               class="...CubeSuitePlugin.Command.GenerateAllFilesCommand"/>
</ExtensionPath>
```

Note: **this `<ToolbarItem>` has no `shortcut` attribute** → no default shortcut.
In the same file, it's `<View>` / `<Pad>` that have `shortcut` (see §3.2).

`MacroView` is the Peripheral Functions panel:

```xml
<View id="MacroView" title="CubeSuitePlugin_Views_MacroView_Title"
      shortcut="Control|Alt|M" class="...CubeSuitePluginGui.MacroView"/>
<View id="CodeView" ... shortcut="Control|Alt|C" .../>
<Pad  id="ProjectBrowser" ... shortcut="Control|Alt|L" .../>
```

### 1.3 Exact strings (for MSAA comparison) [MEASURED]

Extracted from `CubeSuitePlugin.dll` and `ja-JP\CubeSuitePlugin.resources.dll`'s
`CubeSuitePluginResource.resources`:

| Resource key | en | ja-JP |
|---|---|---|
| `..._Views_MacroView_Toolbar_GenerateCode` | `Generate Code` | `コードを生成する` |
| `..._Views_MacroView_Toolbar_GenerateCode_Tip` | `Generate Code` | `コードを生成します` |
| `..._Views_MacroView_Title` | `Peripheral Functions` | `周辺機能` |
| `..._Views_CodeView_Title` | `Code Preview` | `コード生成プレビュー` |
| `..._MainMenu_ViewMenu_Views_Text` | `&Code Generator 2` | `コード生成2(&C)` |
| `..._MainMenu_ViewMenu_MacroView_Text` | `&Peripheral Functions` | `周辺機能(&P)` |
| `..._MainMenu_ViewMenu_CodeView_Text` | `&Code Preview` | `コード生成プレビュー(&C)` |

Extraction script: `scratchpad\dump-res.ps1`.

---

## 2. Route 1 — Main menu / `WM_COMMAND`

### 2.1 Full menu path [MEASURED]

Scanned out of `Ide.dll`'s string resources, the main menu bar (`scratchpad\scan-ide.ps1`):

```
&File   &Edit   &View   &Project   &Build   &Debug   &Tool   &Window   &Help
```

The strings are laid out as `title..category..description`, e.g. `&Build Project..Build..Builds the project`.
This "category" is exactly the source of the Customize Keyboard dialog's `[Categories]` column (see §3.1).

So the full path to Generate Code is:

```
[View](&V) → [Code Generator 2](&C) → [Peripheral Functions](&P)
   ↓ once the panel is open
First button on the panel toolbar [Generate Code]
```

The mnemonic key sequence is **Alt, V, C, P**.

### 2.2 Is it really an `HMENU`? [INFERRED, provable by probe]

`Ide.dll` references these Infragistics assemblies:

```
Infragistics4.Win.UltraWinToolbars.v12.2   ← menu bar and toolbars
Infragistics4.Win.UltraWinTree.v12.2       ← project tree
Infragistics4.Win.UltraWinDock.v12.2       ← dockable panels
Infragistics4.Win.v12.2 / UltraWinGrid / UltraWinTabbedMdi / ...
```

And the Customize Keyboard dialog described by the CHM
(`docs/chm/po-ProjectOperation/Output/po_D_KeySetting.html`:
`[Categories]` / `[Commands]` / `[Specify a Shortcut]` / `Assign` / `Remove` / `Reset All`)
**is, verbatim, Infragistics `UltraToolbarsManager`'s built-in customization dialog**.

Add to that: what's stored in the user settings file is `OriginalToolbarLayout_Rev_144` / `LastToolbarLayout`
(a base64 blob from `UltraToolbarsManager.SaveAsBinary()`, see §3.3) —

→ **CS+'s menu is a self-drawn WinForms control, not a Win32 menu.**
`GetMenu(hMainWnd)` should return `NULL` — there's no `HMENU`, no menu item ID,
and `WM_COMMAND` has no ID to send.

**This route is judged a dead end.** `probe-csplus-ui.ps1` will print the result of `GetMenu` directly,
and if there really is an `HMENU`, it will also dump the entire menu tree (pos / id / text).

---

## 3. Route 2 — Keyboard

### 3.1 Customize Keyboard does exist [MEASURED]

`docs/chm/po-ProjectOperation/Output/po_D_KeySetting.html`:

> How to open: User Setting dialog's `[Toolbars]` tab → `[Keyboard...]` button

The keys that can be assigned are **a fixed list**, with no Ctrl+Alt combinations:

```
None / F1–F12 / Shift+F1–F12 / Ctrl+F1–F12 / Alt+F1–F12 / Ctrl+Shift+F1–F12
Ctrl+A–Z / Ctrl+Shift+A–Z / Ctrl+0–9 / Ctrl+Shift+0–9 / Alt+0–9
Insert / Ctrl+Insert / Shift+Insert / Delete / Ctrl+Delete / Shift+Delete
Alt+Left / Alt+Right / Alt+Up / Alt+Down / Alt+Backspace
```

### 3.2 Generate Code has no default shortcut [MEASURED]

- The CS+ default shortcut table (Table F.1) in `po_shortcut.html` **has no Code Generator entries at all**
- That table has **no Ctrl+Alt combinations whatsoever**
- The Customize Keyboard assignable list also **has no Ctrl+Alt**

→ The `shortcut="Control|Alt|M"` entries in the `.addin` are declarations from Code Generator's
**standalone workbench framework**, and **very likely aren't picked up by CS+'s adapter layer**. [INFERRED]
`probe-keyboard.ps1 -Test Shortcut` will actually send a Ctrl+Alt+M to confirm this.

### 3.3 Can shortcut settings be written programmatically? [MEASURED — the file can be found, but touching it is not recommended]

CS+'s per-user settings live at:

```
C:\Users\<user>\AppData\Local\Renesas Electronics CS+\c1_user.mtpu    (551 KB)
```

(Not `%APPDATA%`, and not the registry — there's no Renesas entry anywhere under `HKCU\Software`.)

The file format is a .NET **BinaryFormatter**-serialized

```
Dictionary<System.Guid,
           RenesasElectronics.MicomTool.Configuration.ConfigurationDataTable,
           Ide, Version=3.12.10.1>
```

It contains three relevant keys (`scratchpad\scan-mtpu.ps1`):

```
OriginalToolbarLayout_Rev_144   ← Infragistics toolbar/shortcut layout blob (base64, compressed)
LastToolbarLayout               ← same as above
VisibleSolutionToolbar = True
```

Programmatically assigning a shortcut would mean: load `Ide.dll` → BinaryFormatter deserialize →
locate the blob → `UltraToolbarsManager.LoadFromBinary()` → change `ToolBase.SharedProps.Shortcut`
→ write it back — and **it can only be written while CS+ is closed** (CS+ overwrites the whole file on exit).

**The cost/benefit is far worse than Route 3; not recommended.** Recorded here so it doesn't need to be looked into again.

### 3.4 The pragmatic version: "have a human set the shortcut once"

If Route 3 also fails, fall back to this:

1. A human opens CS+ → User Setting → Toolbars → Keyboard…
2. Find the Code Generator-related category under `[Categories]`, find `Generate Code` under `[Commands]`
3. Assign an unused key (e.g. `Ctrl+Shift+G`)
4. After that, the MCP just needs to `SetForegroundWindow` + `SendInput` that key

**Unverified critical assumption**: whether Generate Code actually appears in Customize Keyboard's
`[Commands]` list. It's **the panel's own toolbar**, and might belong to a different
`UltraToolbarsManager` instance, which the main window's customization dialog may not necessarily enumerate. [INFERRED]
This one can only be settled by asking a human to open the dialog and look.

---

## 4. Route 3 — MSAA / IAccessible ★

**This is the most promising route, and the static evidence is very solid.**

### 4.1 Infragistics has a complete MSAA implementation [MEASURED]

Compiled a small program with `csc.exe` (`scratchpad\Wiring.cs` → `Wiring.exe`) to load the assemblies and inspect them:

```
=== Infragistics.Win.UltraControlBase           base=System.Windows.Forms.Control
       NestedType  UltraControlAccessibleObject

=== Infragistics.Win.UltraWinToolbars.UltraToolbarsDockArea   base=UltraControlBase
       Method  CreateAccessibilityInstance          ← overridden, HWND will respond to WM_GETOBJECT
       Method  AccessibilityNotifyClientsInternal
       Field   accessibleObject

=== Infragistics.Win.UltraWinToolbars.ToolBase
       Property  AccessibilityObject
       Property  AccessibleChildCount / AccessibleState / AccessibleValue
       Method    CreateAccessibilityInstance / GetAccessibleChild
       NestedType ToolAccessibleObject

=== Infragistics.Win.UltraWinTree.UltraTree      base=UltraControlBase
       Method  CreateAccessibilityInstance
       Method  CreateNodeAccessibilityInstance
=== Infragistics.Win.UltraWinTree.UltraTreeNode
       Property  AccessibilityObject
       NestedType NodeAccessibleObject
```

And all three key AccessibleObjects **override `DoDefaultAction`**:

```
=== ToolBase+ToolAccessibleObject          base=Infragistics.Win.AccessibleObjectWrapper
    virt DoDefaultAction     ← this is "press it"
    virt get_DefaultAction   virt get_Bounds     virt get_Name
    virt get_Role            virt get_State      virt get_KeyboardShortcut
    virt Select              virt HitTest        virt GetChild / GetChildCount

=== MenuItemBase+MenuItemAccessibleObject  (same set as above — menu items can also be pressed via MSAA)
=== UltraTreeNode+NodeAccessibleObject     (same as above, plus Select / GetVisibleSibling)
```

Meaning:

- **Every tool on the toolbar is an MSAA-accessible object, and can `accDoDefaultAction`**
- **Every item on the main menu is too** (so in theory you could navigate View → Code Generator 2 → Peripheral Functions purely with MSAA, without sending any keystrokes)
- **Every node in the project tree is too** (can `Select` + `DoDefaultAction` to expand/open the Peripheral Functions panel)

### 4.2 "MSAA was already tried" is a misunderstanding — it was never actually tried [MEASURED]

Two scripts from an earlier investigation remain in scratchpad, **named MSAA, but neither one ever touched MSAA**:

| Script | Claimed purpose | What it actually does |
|---|---|---|
| `msaa-probe.ps1` | MSAA probing | Just a class survey via `EnumChildWindows` + `GetClassName`. **Not a single line of oleacc** |
| `msaa2.ps1` | "does CS+ expose an MSAA tree?" | Uses `AutomationElement.FromHandle` + `TreeWalker.RawViewWalker` — **still UIA**. Its own comment says "MSAA elements surface in UIA through the legacy bridge" — which is exactly the assumption that was never verified |

And **both scripts scan immediately after opening the project**, with no step that opens the "Peripheral Functions" panel.
If the panel isn't open, the Generate Code button simply doesn't exist to begin with (§1.1).

→ **The `AccessibleObjectFromWindow` + `IAccessible` route has, to date, never actually been run.**
The verification log's §A1 table "UI Automation — CS+ is invisible to automation" only covers UIA and Win32;
it does not include MSAA.

### 4.3 Why UIA can't see it, but MSAA might

These are different APIs. For "an HWND with no native UIA provider," UIA has to bridge through an **MSAA proxy**,
and this bridge silently fails to produce child nodes under several conditions:

- The panel wasn't open at scan time (§1.1) — both earlier scripts fell into this
- Wrong UIA client threading model (the official UIA guidance recommends the client run MTA; PowerShell 5.1 defaults to STA)
- The proxy stops at the HWND boundary

**Calling `AccessibleObjectFromWindow` + `IAccessible` directly bypasses this bridge entirely.**
The earlier "UIA only has 13 elements" finding cannot be used to rule out MSAA.

### 4.4 What has been verified [MEASURED]

`probe-csplus-ui.ps1`'s MSAA mechanism **has already been verified to work against another process**
(using explorer.exe as a target, successfully cross-process reading `accName` / `accRole` /
`accDefaultAction` (returns "Press") / `accLocation` screen rectangle).
So the only remaining unknown is "will CS+'s side respond," not the script itself.

### 4.5 What hasn't been verified [INFERRED]

- While CS+ is running, whether `UltraToolbarsDockArea`'s HWND actually responds to `WM_GETOBJECT`
- Whether `ToolAccessibleObject.DoDefaultAction()` actually triggers `GenerateAllFilesCommand.Execute()`
  (only decompilation could confirm this with 100% certainty; but `DefaultAction` is overridden, `Role` is push button,
  and Infragistics's convention is that `DoDefaultAction` = trigger ToolClick)

---

## 5. Route 4 / 5

### 5.1 Infragistics dedicated automation assembly — does not exist [MEASURED]

The CS+ install directory only has these Infragistics assemblies (v12.2):

```
Infragistics4.Win.v12.2                     Infragistics4.Win.UltraWinToolbars.v12.2
Infragistics4.Win.UltraWinTree.v12.2        Infragistics4.Win.UltraWinDock.v12.2
Infragistics4.Win.UltraWinGrid.v12.2        Infragistics4.Win.UltraWinTabbedMdi.v12.2
Infragistics4.Win.UltraWinEditors.v12.2     Infragistics4.Win.UltraWinTabControl.v12.2
Infragistics4.Win.UltraWinListView.v12.2    Infragistics4.Win.UltraWinStatusBar.v12.2
Infragistics4.Win.Misc.v12.2                Infragistics4.Shared.v12.2
Infragistics4.Win.UltraWinDataSource.v12.2  Infragistics4.Documents.*
```

**There is no** `Infragistics.Win.TestAutomation`-type testing/automation assembly.
Infragistics's automation support was always built on the `AccessibleObject` set from §4.1,
which means **Route 4 and Route 3 are actually the same route**.

### 5.2 Coordinate click — coordinates can be "computed," and success/failure can be verified

The earlier verdict of "too fragile" was based on **hardcoded coordinates**. But in fact they don't need to be hardcoded:

- `IAccessible::accLocation` (= `ToolAccessibleObject.Bounds`, confirmed overridden)
  directly returns the button's **screen rectangle**. Click the rectangle's center.
  No matter how resolution/DPI/panel layout change, the rectangle is queried live.
- Success/failure has a reliable oracle: **the `LastWriteTime` of the generated files**
  (`r_cg_*.c` / `r_cg_*.h` / `r_systeminit.c` / `r_main.c`).
  Take one snapshot before the action and one after; if any file was modified, it succeeded.

So the correct positioning for coordinate click is as a fallback for "**MSAA locate + physical click**,"
used only when `accDoDefaultAction` produces no response. `invoke-generate-code.ps1 -Execute -ViaClick`
is exactly this mode.

**The only real drawback**: CS+ needs to be in the foreground and the mouse gets hijacked — this can't run in a locked session.

---

## 6. Probe scripts

> ⚠️ **All of them are gone** (checked 2026-08-17): `probe-csplus-ui.ps1`,
> `invoke-generate-code.ps1`, `probe-keyboard.ps1`, `dump-res.ps1`,
> `scan-ide.ps1`, `scan-mtpu.ps1` and `Wiring.cs`/`.exe`. The session scratchpad
> directory survives but has no `.ps1` at its root at all. Nothing in this
> section can be re-run without rebuilding it first — the descriptions below are
> the spec, and that is now their only purpose. **Anything worth re-running
> belongs in `tools/`, which is the lesson these deletions keep teaching.**

~~All located at~~

```
<session scratchpad>\
```

All three main scripts are already **UTF-8 with BOM** (without a BOM, PowerShell 5.1 reads Chinese comments as cp950 and hits a syntax error)
and have passed the `[Parser]::ParseFile` check.

### 6.1 `probe-csplus-ui.ps1` — read-only inventory ★ run this one first

**Fully read-only**: sends no clicks, no keystrokes, calls no `accDoDefaultAction` / `accSelect`,
and calls no `SetForegroundWindow`. Safe to attach to a CS+ instance someone else already has open.

Answers four things in one run:

1. All of `CubeSuiteW+.exe`'s top-level windows
2. Whether `GetMenu()` is a real `HMENU` (if so, also dumps the whole menu tree's pos/id/text)
3. All child HWNDs (class / text / rect / visible)
4. Each HWND's `IAccessible` tree (`accName` / `accRole` / `accState` /
   `accDefaultAction` / `accKeyboardShortcut` / `accValue` / `accDescription` / screen rectangle),
   trying all three object ids: `OBJID_WINDOW` / `OBJID_MENU` / `OBJID_CLIENT`

How to run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<scratchpad>\probe-csplus-ui.ps1"
```

Output is written to `csplus-ui-dump.txt` in the same directory; stdout only prints a summary and matched nodes
(matched against `Generate Code|コードを生成|Peripheral Functions|周辺機能|Code Generator|コード生成|Code Preview`).

**Before running, make sure a human opens the "Peripheral Functions" panel in CS+ first**,
otherwise the Generate Code button doesn't exist (§1.1). Recommend running twice (panel closed / panel open) for comparison — this also verifies, as a side effect, whether "UIA saw nothing earlier" was caused by the panel being closed.

For self-verification (doesn't need CS+):

```powershell
... -File <path above> -ProcessName explorer -MaxDepth 4 -MaxNodes 600 -Out <some file>
```

Exit code: `0` normal, `2` CS+ process not found.

### 6.2 `invoke-generate-code.ps1` — actually presses it

Three stages; the default is **search only, no action**:

```powershell
$P = "<scratchpad>\invoke-generate-code.ps1"

# 1) Search (safe): just print out the candidate nodes found and their accDefaultAction
powershell -NoProfile -ExecutionPolicy Bypass -File $P -VerifyDir "<repo>\fixtures\codegen-probe"

# 2) Invoke: call accDoDefaultAction
powershell -NoProfile -ExecutionPolicy Bypass -File $P -Execute -VerifyDir "<repo>\fixtures\codegen-probe"

# 3) Click: when MSAA can find it but can't press it, physically click the coordinates derived from accLocation
powershell -NoProfile -ExecutionPolicy Bypass -File $P -Execute -ViaClick -VerifyDir "<repo>\fixtures\codegen-probe"
```

`-VerifyDir` compares the `LastWriteTimeUtc` of `r_cg_*.c` / `r_cg_*.h` / `r_systeminit.c` / `r_main.c`
in that folder before and after the action, waiting up to `-WaitSeconds` (default 25) seconds.
**This is the only trustworthy success/failure criterion** (echoing CLAUDE.md §1.1).

Exit code: `0` success, `2` no CS+, `3` node not found, `4` accLocation invalid,
`5` `accDoDefaultAction` threw an exception, `6` pressed but no file was changed (failure).

> ⚠️ Use `fixtures/codegen-probe`; don't use `fixtures/sample-project` as the guinea pig.
> Generating code rewrites 12 files (measured in verification log B-1).

### 6.3 `probe-keyboard.ps1` — keyboard route (**sends keystrokes, not read-only**)

```powershell
$K = "<scratchpad>\probe-keyboard.ps1"

powershell -NoProfile -ExecutionPolicy Bypass -File $K -Test ScanOnly    # scan only, no keys sent
powershell -NoProfile -ExecutionPolicy Bypass -File $K -Test Shortcut    # sends Ctrl+Alt+M
powershell -NoProfile -ExecutionPolicy Bypass -File $K -Test Mnemonic    # sends Alt,V,C,P
powershell -NoProfile -ExecutionPolicy Bypass -File $K -Test Both
```

Criterion: scan MSAA once before and once after the action, checking whether a node with `accName`
`Peripheral Functions` / `周辺機能` has newly appeared.
It calls `SetForegroundWindow` first, and simply gives up (exit code 4) if it can't grab the foreground — it won't send keys blindly.
If the Mnemonic attempt fails, it sends two extra `Esc` presses to close any leftover menu.

### 6.4 Helper scripts (used for this investigation, kept for reference)

| Filename | Purpose |
|---|---|
| `dump-res.ps1` | Extracts `CubeSuitePlugin.dll`'s `.resources` (the table in §1.3) |
| `Wiring.cs` / `Wiring.exe` | Reflection-lists Infragistics's AccessibleObject and `DoDefaultAction` (§4.1) |
| `scan-ide.ps1` | Scans `Ide.dll`'s main menu title strings (§2.1) |
| `scan-mtpu.ps1` | Scans `c1_user.mtpu`'s toolbar/shortcut key names (§3.3) |

> PowerShell 5.1 doing `GetMembers` on Infragistics types causes a **StackOverflow** (the ETS adapter blows up),
> so §4.1 was run by compiling `Wiring.cs` with `csc.exe`, not via PowerShell reflection.

---

## 7. Recommended execution order

1. A human opens CS+, loads `fixtures/codegen-probe`, **opens the Peripheral Functions panel**
2. Run `probe-csplus-ui.ps1` → check `csplus-ui-dump.txt`
   - `name='Generate Code' role='push button' default='...'` present → Route 3 confirmed, skip to 4
   - Nothing found → run it again with the panel closed for comparison, confirm the difference
   - `GetMenu` turns out to be non-NULL → Route 1 is back in play, use it preferentially
3. Run `invoke-generate-code.ps1` (without `-Execute`) to confirm it can be found and the candidate is unique
4. Run `invoke-generate-code.ps1 -Execute -VerifyDir ...`
   - Exit 0 → **success, the whole project's blocker is cleared**
   - Exit 6 (pressed but no response) → switch to `-Execute -ViaClick`
5. Only fall back to keyboard if both 3 and 4 fail: `probe-keyboard.ps1 -Test Both`,
   then per §3.4 ask a human to assign a shortcut once in Customize Keyboard

---

## 8. Incidental findings (out of scope for this task, but worth noting)

### 8.1 `/ps`'s official standing on the GUI build

`docs/chm/po-ProjectOperation/Output/po_function_command.html` places `/ps` under
**"(3) Plug-in Options,"** and that section immediately follows the syntax for
**"(2) When executing CubeSuiteW+.exe,"** whose syntax form also includes `[ plug-in-option [ plug-in-parameter ,...]]`.
In other words, **the official documentation really does treat `/ps` as an option the GUI build also accepts**.

The verification log §A1's measured finding was "the GUI build doesn't execute the script." One variable that was never ruled out is
**CS+'s rapid-start standby process**: `CubeSuiteW+.exe` has an `/nrs` option
("if CS+ is already in rapid-start standby, ignore it and open a separate process instead").
If startup gets taken over by an existing standby process, the command-line options were quite possibly dropped wholesale.

→ **Worth testing again**: `CubeSuiteW+.exe /nrs /ps <script> <project.mtpj>`.
If the GUI build really does run `/ps`, that would be **the cleanest solution** — because in the GUI process
`CodePart2Plugin.Instance` is alive, and `GenerateAllFilesCommand().Execute()`
would run with the correct device environment (avoiding the §A1 Route 3 trap of "generating RL78 code using CC78K0R").

### 8.2 The 61246 socket has no Code Generator command [MEASURED]

`Plugins\PythonConsole\integration_service\isserver\csplus_server.py`'s full command set
(`LaunchDebugSession` / `ReadMemory` / `AddAddressBreakpoint` / `GetTimers` …)
is entirely debug-oriented — **there is no entry point at all for executing arbitrary Python or generating code**.
This route is confirmed closed; no need to check it again.

### 8.3 User plugin folder

Exists at `C:\Users\<user>\CS+ Plugins\for CC` (empty).
CS+ supports loading user plugins from here → in theory, one could write an in-process plugin
that calls `GenerateAllFilesCommand` directly inside the GUI process.
This would be the most stable approach, but it requires researching CS+'s plugin API and signing requirements, which this investigation did not do.
