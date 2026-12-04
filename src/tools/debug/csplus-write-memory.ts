import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import {
    classifySfrAddress,
    formatAddress,
    resolveAddress,
    sfrRefusal,
} from "../../utils/address.js";

/**
 * Same ceiling csplus_read_memory uses. Writing is the more dangerous direction,
 * so it had no business being the unbounded one: a runaway length here scribbles
 * over the target, and the 61246 protocol has no request id, so one oversized
 * command desynchronises every reply after it.
 *
 * Separators are stripped before this is checked, so the schema limit is generous
 * enough to allow the spaced-out form of a full-size payload.
 */
const MAX_BYTES = 4096;
const MAX_HEX_DIGITS = MAX_BYTES * 3;

export const definition: ToolDefinition = {
    name: "csplus_write_memory",
    description:
        "Write bytes to target memory in an open CS+ debug session, then read them back to " +
        "confirm. The address may be hex, decimal or a symbol name.",
    inputSchema: {
        address: z.string().describe('Address or symbol, e.g. "0xFFE00" or "counter".'),
        data: z
            .string()
            .max(MAX_HEX_DIGITS)
            .describe(
                'Bytes as hex, e.g. "0A1B2C" or "0a 1b 2c". Separators are ignored; the ' +
                    `length must be even, and at most ${MAX_BYTES} bytes per call.`,
            ),
        verify: z
            .boolean()
            .optional()
            .default(true)
            .describe("Read the range back afterwards and report whether it matches."),
        allowSfr: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Write to an SFR-range address anyway. The bytes will land somewhere other " +
                    "than the register you named; this exists for diagnosing the addressing " +
                    "behaviour itself.",
            ),
    },
    category: "debug",
    annotations: {
        title: "CS+ Write Memory",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const clean = (args.data as string).replace(/[^0-9a-f]/gi, "");

        if (clean.length === 0) return errorResult("No hex data given.");
        if (clean.length % 2 !== 0) {
            return errorResult(
                `Hex data must describe whole bytes; got ${clean.length} hex digits.`,
            );
        }
        if (clean.length / 2 > MAX_BYTES) {
            return errorResult(
                `Refusing to write ${clean.length / 2} bytes in one call; the limit is ` +
                    `${MAX_BYTES}. Split it into several writes.`,
            );
        }

        try {
            const address = await resolveAddress(session, args.address as string);
            const length = clean.length / 2;

            const sfr = classifySfrAddress(address);
            if (sfr.blocked && args.allowSfr !== true) {
                return errorResult(sfrRefusal(sfr.blocked.name, sfr.blocked.address, "write to"));
            }

            await session.writeMemory(address, length, clean);

            let verified: boolean | null = null;
            let readBack: string | null = null;
            if (args.verify !== false) {
                const got = (await session.readMemoryBytes(address, length))
                    .map((b) => b.toString(16).padStart(2, "0"))
                    .join("");
                readBack = got;
                verified = got.toLowerCase() === clean.toLowerCase();
            }

            const result = {
                address: formatAddress(address),
                bytesWritten: length,
                wrote: clean.toLowerCase(),
                readBack,
                verified,
                ...(sfr.hint ? { hint: sfr.hint } : {}),
                ...(sfr.blocked
                    ? {
                          warning:
                              `Wrote into the ${sfr.blocked.name} area with allowSfr. The ` +
                              "bytes did not go to the peripheral register of that address.",
                      }
                    : {}),
            };

            return verified === false
                ? errorResult(
                      `Write did not take effect.\n${JSON.stringify(result, null, 2)}\n` +
                          "The region may be flash, read-only, or outside the mapped memory.",
                  )
                : jsonResult(result);
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
