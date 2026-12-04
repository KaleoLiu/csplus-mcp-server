/**
 * Instructions sent to the client in the MCP `initialize` result.
 *
 * Why this exists: the rules that keep the hardware safe lived only in this
 * repository's CLAUDE.md and skills. A session opened anywhere else -- which is
 * every customer session, since this server ships to customers (CLAUDE.md 1.2e)
 * -- never sees either. MCP's `instructions` field is the standard way for a
 * server to carry its own operating rules, and clients add it to the model's
 * context.
 *
 * Keep it short, keep it to what is costly when missed, and keep anything
 * specific to a customer, a board or a part out of it. Every tool named here is
 * checked against the real tool list by tests/contracts/instructions.test.ts.
 */
export const SERVER_INSTRUCTIONS = `CS+ MCP server: drives Renesas CS+ for CC (RL78) -- build, Code Generator, flash and on-chip debug. Several actions below cannot be undone; follow these rules.

IRREVERSIBLE
- Never kill a CubeSuite+.exe process (taskkill or otherwise). A CS+ killed while holding a debug session never disconnects the emulator, and an E2 Lite then stays claimed until its USB cable is physically replugged. Use csplus_cleanup, which asks CS+ to leave first.
- Never use csplus_debug_control "run" with waitForBreak to find out whether some code executes. Set a breakpoint, "run" with waitForBreak false, wait, then read csplus_debug_status: running:false means it halted there.
- Never build with -ocdbg=84; use 85. 84 does not erase flash on a security-ID mismatch, which locks the chip permanently. csplus_flash_program refuses such an image unless explicitly allowed.

DEBUGGING
- "run" restarts the program from reset. To carry on from a halt, use "continue".
- Breakpoints and action events both survive across sessions, in two separate lists. At the start of a session clear both: csplus_breakpoint "clear", then csplus_action_log "clear".
- Read peripheral registers (SFRs) by name with csplus_evaluate_expression or csplus_list_sfr, never with csplus_read_memory, which returns plausible wrong values in the SFR range.
- A debug session and the flash tools share one emulator: call csplus_debug_stop before any csplus_flash_* tool.
- An error saying an operation "needs the CS+ Integration Service socket" means that one feature is unavailable on this CS+ install. The session itself is fine.

FLASHING
- rfp-cli checks only the device family, so an image built for the wrong part programs cleanly. Confirm the connected part with csplus_flash_info before programming.
- csplus_flash_info and csplus_flash_verify leave the target reset after they finish.

CODE GENERATOR
- r_cg_*.c/h, r_main.c and r_systeminit.c are generated. Only text between the "Start user code" and "End user code" markers survives regeneration, and in Overwrite mode not even that. Call csplus_check_generated_code before editing them.
- Set peripheral options with csplus_peripheral_controls and csplus_set_peripheral_control, by their text. A list setting stores a position, and positions differ between parts.

GENERAL
- CS+ exits with code 0 even when it fails. Trust the tools' results, never an exit code.`;
