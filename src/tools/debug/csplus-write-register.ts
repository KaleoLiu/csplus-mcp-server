import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

/**
 * Write a CPU register.
 *
 * The 61246 socket reads registers but cannot write them, so this goes through
 * the daemon script to `debugger.Register.SetValue`. Two things about that API
 * shape the tool:
 *
 *  - It returns False on refusal instead of raising. An unknown register name
 *    would otherwise look like a successful write, so the script turns False
 *    into an error and this reports it.
 *  - Acceptance is not the same as effect. The value is read back and compared,
 *    because a register with reserved or masked bits will take the write and
 *    hold something else -- PSW being the obvious candidate.
 */

/** Registers where a wrong value does not just corrupt data but control flow. */
const CONTROL_REGISTERS = new Set(["pc", "sp", "psw", "es", "cs"]);

export const definition: ToolDefinition = {
    name: "csplus_write_register",
    description:
        "Write a CPU register in an open CS+ debug session -- set PC to skip or re-run a " +
        "line, fix up a corrupted SP, or seed a general-purpose register before continuing. " +
        "The target must be halted. The value is read back and reported, since a register " +
        "with masked bits can accept a write and hold something else.",
    inputSchema: {
        register: z
            .string()
            .describe(
                'Register name as CS+ knows it, e.g. "pc", "sp", "psw", "a", "bc". ' +
                    'Bank-qualified names work too, e.g. "A:RB1". Use csplus_read_register to ' +
                    "see what this device exposes.",
            ),
        value: z
            .number()
            .int()
            .describe("Value to write. Decimal here; the result reports it in hex as well."),
        allowControlRegister: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Required to write pc, sp, psw, es or cs. Those change where the program goes " +
                    "rather than what it computes: a wrong PC lands mid-instruction and a wrong " +
                    "SP makes the next return jump somewhere arbitrary, and neither fails at " +
                    "the moment you write it -- it fails later, looking like a program bug.",
            ),
    },
    category: "debug",
    annotations: {
        title: "CS+ Write Register",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const register = (args.register as string).trim();
        const value = args.value as number;

        const isControl = CONTROL_REGISTERS.has(register.toLowerCase().split(":")[0]);
        if (isControl && args.allowControlRegister !== true) {
            return errorResult(
                `"${register}" controls where the program goes, not just what it computes. ` +
                    "Pass allowControlRegister: true if that is what you mean.\n\n" +
                    "Setting pc jumps execution: land between instructions and the target " +
                    "executes rubbish. Setting sp relocates the stack, so the next return goes " +
                    "to whatever happens to be there. Neither reports an error when written -- " +
                    "the damage appears later and reads as a bug in the program.",
            );
        }

        try {
            const before = await session.getRegister(register).catch(() => null);
            const { readBack } = await session.setRegister(register, value);

            const hex = (n: number) => `0x${n.toString(16).toUpperCase()}`;
            return jsonResult({
                register,
                wrote: value,
                wroteHex: hex(value),
                readBack,
                readBackHex: hex(readBack),
                ...(before !== null ? { previous: before, previousHex: hex(before) } : {}),
                verified: readBack === value,
                ...(readBack === value
                    ? {}
                    : {
                          warning:
                              `CS+ accepted the write but ${register} now reads ${hex(readBack)}, ` +
                              `not ${hex(value)}. The register has bits it does not let you set ` +
                              "-- reserved or hardware-driven ones. The value in effect is the " +
                              "one that was read back.",
                      }),
                ...(isControl
                    ? {
                          note:
                              "This is a control register. Execution resumes from the new value " +
                              'on the next continue or step -- use csplus_debug_control "continue", ' +
                              'not "run", or the reset will discard it.',
                      }
                    : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
