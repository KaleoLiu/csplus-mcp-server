import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { formatAddress } from "../../utils/address.js";

/**
 * Disassemble around an address, via `debugger.Assemble.Disassemble`.
 *
 * The socket cannot do this, and its absence showed: when PC sat at 0x64CB
 * during the hardware session, working out what code that was meant grepping the
 * .map for the enclosing symbol and inferring the rest. Disassembly answers it
 * directly, including the case the map cannot help with -- PC in the middle of
 * an instruction, or in code with no symbol at all.
 */

const MAX_INSTRUCTIONS = 200;

export const definition: ToolDefinition = {
    name: "csplus_disassemble",
    description:
        "Disassemble instructions at an address or symbol in an open CS+ debug session, with " +
        "the machine code bytes and the mnemonic per instruction. The target must be halted. " +
        'Use it to see what the program is actually about to execute -- pass "pc" to ' +
        "disassemble from where it is stopped right now.",
    inputSchema: {
        address: z
            .string()
            .describe(
                'Where to start: a symbol name ("main", "update_display"), a hex address ' +
                    '("0x64CB"), or "pc" for wherever the target is halted.',
            ),
        count: z
            .number()
            .int()
            .positive()
            .max(MAX_INSTRUCTIONS)
            .optional()
            .default(16)
            .describe("How many instructions to disassemble."),
    },
    category: "debug",
    annotations: {
        title: "CS+ Disassemble",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const requested = (args.address as string).trim();
        const count = (args.count as number | undefined) ?? 16;

        try {
            // "pc" is not a symbol CS+ would resolve, so turn it into the address
            // first -- and report which one, since that is half the answer.
            let address = requested;
            let pc: number | null = null;
            if (/^pc$/i.test(requested)) {
                pc = await session.getRegister("pc");
                address = formatAddress(pc);
            }

            const rows = await session.disassemble(address, count);

            if (rows.length === 0) {
                return errorResult(
                    `CS+ disassembled nothing at "${requested}". If that was a symbol name, ` +
                        "check it against csplus_map_analysis; if it was an address, it may be " +
                        "outside the mapped memory.",
                );
            }

            return jsonResult({
                from: requested,
                startAddress: formatAddress(rows[0].address),
                ...(pc !== null ? { pc: formatAddress(pc) } : {}),
                count: rows.length,
                instructions: rows.map((row) => ({
                    address: formatAddress(row.address),
                    code: row.code,
                    mnemonic: row.mnemonic,
                    ...(pc !== null && row.address === pc ? { isPc: true } : {}),
                })),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
