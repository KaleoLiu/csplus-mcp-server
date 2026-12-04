import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_read_register",
    description:
        "Read CPU registers in an open CS+ debug session. Defaults to the RL78 core set " +
        "(pc, sp, psw, and the general-purpose registers). The target must be halted.",
    inputSchema: {
        registers: z
            .array(z.string())
            .optional()
            .describe('Register names to read, e.g. ["pc", "sp"]. Omit for the RL78 core set.'),
    },
    category: "debug",
    annotations: {
        title: "CS+ Read Registers",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

/** RL78 programmer's model: PC/SP/PSW plus the eight 8-bit GPRs of the current bank. */
const RL78_CORE_REGISTERS = ["pc", "sp", "psw", "a", "x", "b", "c", "d", "e", "h", "l"];

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const names = (args.registers as string[] | undefined) ?? RL78_CORE_REGISTERS;

        try {
            const values: Record<string, string> = {};
            const failed: Record<string, string> = {};

            for (const name of names) {
                try {
                    const v = await session.getRegister(name);
                    values[name] = `0x${v.toString(16).toUpperCase()}`;
                } catch (err) {
                    // Register sets differ per device; report rather than abort.
                    failed[name] = err instanceof Error ? err.message : String(err);
                }
            }

            if (Object.keys(values).length === 0) {
                return errorResult(
                    "No register could be read. The target may be running, or the debug tool " +
                        `may not expose these names.\n${JSON.stringify(failed, null, 2)}`,
                );
            }

            return jsonResult({
                registers: values,
                ...(Object.keys(failed).length > 0 ? { unavailable: Object.keys(failed) } : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
