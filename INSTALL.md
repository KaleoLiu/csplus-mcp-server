# CS+ MCP Server — installation and use

Lets Claude Code drive Renesas **CS+ for CC** (RL78) over MCP: build, analyse,
flash, debug.

---

## 1. Requirements

| Item | Version / notes |
|---|---|
| Node.js | >= 20.0.0 |
| CS+ for CC | 9.16 or later (verified on 9.16.00.09) |
| CC-RL | installed with CS+ (verified on V1.16.00) |
| Renesas Flash Programmer | V3.23 or later; needed by the flash tools |
| Debugger | E1 / E2 / E2 Lite / E20, or the built-in Simulator |
| OS | Windows 10 / 11 |

---

## 2. Installation

### Installing the skills — do not skip this

The server ships three skills, and they do **not** load from where npm puts
them. Claude Code reads `<project>/.claude/skills/` and `~/.claude/skills/`;
a dependency's `node_modules/…/.claude/skills/` is neither, so the files sit on
disk unread. From the project you will be working in:

```bash
npx csplus-install-skills          # into ./.claude/skills
npx csplus-install-skills --user   # or into ~/.claude/skills, for every project
```

It never overwrites a skill that is already there unless you pass `--force`.
Start a new session afterwards.

This matters more than it sounds. The skills carry the warnings for the actions
that cannot be undone — a hard kill costing a physical USB replug, an option byte
value that locks the chip permanently, `run` being a reset rather than a
continue. Without them the tools still work and nothing tells you any of that.
[USAGE.md](USAGE.md) has the short version; read its first table before
attaching hardware.

### From source

```bash
git clone <repo-url> "C:\CS+ MCP"
cd "C:\CS+ MCP"
npm install
```

`npm install` runs the build through the `prepare` script, so `dist/index.js` —
the entry point — exists afterwards. To rebuild by hand, `npm run build` (it
cleans `dist/` first).

---

## 3. Configuring the CS+ paths

**Usually unnecessary.** The server auto-detects on startup:

- CS+: `C:\Program Files (x86)\Renesas Electronics\CS+\CC`
- CC-RL: `<CS+>\CC-RL\V*\bin`, taking the highest version
- rfp-cli: `C:\Program Files (x86)\Renesas Electronics\Programming Tools\Renesas Flash Programmer V*\rfp-cli.exe`

To override, the precedence is
`defaults < csplus-mcp-server.config.json < environment variables`.

### Option A: environment variables

```powershell
setx CSPLUS_PATH "C:\Program Files (x86)\Renesas Electronics\CS+\CC"
setx CSPLUS_CONSOLE_CODEPAGE 950
```

### Option B: a config file (`csplus-mcp-server.config.json` in the repo root)

```json
{
  "installations": [
    {
      "version": "9.16",
      "basePath": "C:\\Program Files (x86)\\Renesas Electronics\\CS+\\CC"
    }
  ],
  "defaultInstallation": "9.16",
  "toolchainPaths": {
    "ccrlBin": "C:\\Program Files (x86)\\Renesas Electronics\\CS+\\CC\\CC-RL\\V1.16.00\\bin",
    "rfpCli": "C:\\Program Files (x86)\\Renesas Electronics\\Programming Tools\\Renesas Flash Programmer V3.23\\rfp-cli.exe"
  },
  "consoleCodepage": 950,
  "logLevel": "info",
  "timeouts": {
    "scriptMs": 180000,
    "buildMs": 300000,
    "rfpMs": 120000,
    "processDefaultMs": 60000
  }
}
```

> `consoleCodepage` matters: CS+ and CC-RL emit in the Windows OEM code page,
> **not UTF-8**. Use `950` for Traditional Chinese, `932` for Japanese, `437`
> for English. Getting it wrong only mangles paths and project names —
> compiler messages themselves are unaffected because of `-msg_lang=english`.

---

## 4. Registering with Claude

### Claude Code

Register with the command; do not hand-edit a settings file:

```bash
claude mcp add --scope user csplus -- node "C:\CS+ MCP\dist\index.js"
```

> ⚠️ **Do not** put `mcpServers` into `~/.claude/settings.json` — that file does
> not take the key, and writing it there produces no error at all, it simply
> does nothing. Claude Code's user-scope MCP configuration actually lives in
> `~/.claude.json`, which the command above maintains.

When working inside the repository, the root already carries a `.mcp.json` that
Claude Code picks up automatically, so no separate registration is needed.
⚠️ The path in it **must stay relative** — `dist/index.js`. This client does not
expand `${workspaceFolder}`, and writing it that way stops the server from
starting (see commit `12a64cc`).

### Claude Desktop (`%APPDATA%\Claude\claude_desktop_config.json`)

The same `mcpServers` block. Restart Claude after editing.

---

## 5. Verifying

Say to Claude:

> Use csplus_project_info on `C:\CS+ MCP\fixtures\sample-project\RL78_G13_Tutorial_Basic_Operation_CC.mtpj`

It should report the device, the project type and the source file list, in about
5–8 seconds (CS+ startup and project load included).

Then try:

> Build this project, then analyse its map file

---

## 6. Typical flows

| What you want | Tools |
|---|---|
| Understand an existing project | `csplus_project_info` → `csplus_list_project_files` → `csplus_get_build_options` → `csplus_map_analysis` |
| Find the safe region before editing | `csplus_list_user_code_regions` (**mandatory before touching `r_cg_*.c`**) |
| Add your own `.c` | `csplus_modify_project_files` (a file not registered in the project is never compiled) |
| **Enable a peripheral** | `csplus_enable_peripheral` → `csplus_set_peripheral_config` → `csplus_generate_code` |
| Change a configured peripheral | `csplus_peripheral_settings` (read) → `csplus_set_peripheral_config` → `csplus_generate_code` |
| Quick syntax check | `csplus_check_syntax` (calls ccrl.exe directly; seconds) |
| Full build | `csplus_build`, then `csplus_explain_error` on failure |
| Make the editor understand the project | `csplus_export_compile_commands` |
| Flash | `csplus_flash_info` → `csplus_flash_program` → `csplus_flash_verify` |
| Debug | `csplus_debug_start` → `csplus_breakpoint` → `csplus_debug_control` → `csplus_evaluate_expression` → `csplus_debug_stop` |
| Watch a variable without freezing the target | `csplus_action_log` (E1/E2 Lite refuse reads while running) |
| Find what writes a variable | `csplus_breakpoint` `watch` → `csplus_backtrace` |
| A CS+ process is stuck | `csplus_cleanup` (lists by default; needs `kill: true` to act) |

The full rules and traps are in [`CLAUDE.md`](CLAUDE.md), with the field
knowledge in [`.claude/skills/`](.claude/skills/). What CS+ can be made to do at
all is in [`docs/CS+-capabilities.md`](docs/CS+-capabilities.md).

---

## 7. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The project or emulator reports busy | A residual CS+ process. Use `csplus_cleanup` (look first, then `kill:true`). ⚠️ Do not `taskkill /F` a process holding a debug session — that wedges the emulator until the USB is replugged |
| The build says success but there is no `.abs` | CS+ **always** exits 0. This server decides from whether the artifact appeared; be careful if you call the CLI yourself |
| **RFP connects but the debugger does not** | On-chip debug is not enabled on the chip. See §8 |
| Two extra warnings on every build | CC-RL trial-period `W0511186` / `W0561018`, filtered automatically |
| Enormous build output on an old project | The compiler-version migration block, folded automatically |
| Paths or project names are mojibake | Wrong `consoleCodepage`; see §3 |
| `csplus_debug_control run` never returns | The target has no reachable breakpoint. Pass `waitTimeoutMs` (default 30 s) — and prefer `waitForBreak: false` plus a status poll, since an expired wait wedges an E2 Lite |
| CS+ cannot be found | Set `CSPLUS_PATH`, or check that `CubeSuite+.exe` exists |

### 7b. Recovering a wedged emulator

Read [README.md](README.md#before-you-attach-hardware--read-this) before your
first hardware session. The short version:

| Question | Answer |
|---|---|
| How do I know it is wedged? | `csplus_flash_info` returns `E3000204`. **`csplus_detect_tools` is not a test** — it still reports the serial, because that read never reaches the firmware handshake |
| How do I clear it? | Physically unplug and replug the USB cable. There is no software path; `pnputil /restart-device` needs elevation the server does not have |
| What caused it? | A debug command that timed out, a residual `CubeSuite+.exe`, or something being force-killed while it held a debug session |
| How do I avoid it? | Never `run` with `waitForBreak` to probe whether code is reached; always `csplus_debug_stop`; use `csplus_cleanup` instead of Task Manager |

If you are testing remotely, make sure somebody can reach the cable.

---

## 8. RL78 hardware debugging: the on-chip debug option byte

`rfp-cli` programs in **flash programming mode** and does not need on-chip
debug. The CS+ debugger uses **OCD mode** and does. So "RFP connects, the
debugger does not" is a very common combination, and has nothing to do with
power, clocks or wiring.

**Check**: parse the `.mot` and look at bit 7 of address `0x000C3`. Clear means
OCD is off.

**Enable**:

```
1. csplus_modify_build_settings  linkAdditionalOptions: "-ocdbg=85"
2. csplus_build                  rebuild: true
3. csplus_flash_program          (RFP can write it without OCD)
4. csplus_debug_start            debugTool: "E2Lite"
```

⚠️ Use `0x85` (enables OCD; erases flash on a security ID mismatch, which is
recoverable). **Do not** use `0x84` (no erase) — once the ID does not match, the
chip is **locked permanently**.

---

## 9. Updating

```bash
cd "C:\CS+ MCP"
git pull
npm install
```

Restart Claude to pick up the new build. After a CS+ or CC-RL upgrade, also run
`npm run data:messages` to rebuild the error message catalogue.

---

## 10. Scope

- **RL78** (CC-RL). The RX and RH850 compilers are present too, but are out of
  scope for this version
- 48 tools: project 6, build 5, config 3, Code Generator 8, flash 6, debug 16,
  analysis 4
- Flashing and interactive debugging through E1 / E2 / E2 emulator Lite
- 3822 official error messages (CS+ 2840 + CC-RL 982)

### How far the verification goes

Development targeted **RL78 + CC-RL V1.16**, CS+ 9.16.00.09.

The whole Code Generator story — headless triggering, enabling peripherals,
writing settings — was reverse-engineered from **this chip's plug-in**. Whether
other devices such as RL78/G14 or G16 take the same path is **entirely unknown**;
it may be identical, or the engine itself may differ (first-generation
`CodePart` versus second-generation `CodePart2`).

Re-verify when changing device. Do not assume.
