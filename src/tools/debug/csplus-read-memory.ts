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
    formatHexDump,
    resolveAddress,
    sfrRefusal,
} from "../../utils/address.js";

export const definition: ToolDefinition = {
    name: "csplus_read_memory",
    description:
        "Read target RAM, code flash or data flash in an open CS+ debug session. The address " +
        "may be hex (0xF1000), decimal, or a symbol name, which is resolved through the loaded " +
        "symbols. This does NOT read peripheral registers -- for an SFR use " +
        "csplus_evaluate_expression with the register name.",
    inputSchema: {
        address: z.string().describe('Address or symbol, e.g. "0xF1000", "1000" or "counter".'),
        length: z.number().int().positive().max(4096).describe("Number of bytes to read."),
        format: z
            .enum(["dump", "bytes", "raw"])
            .optional()
            .default("dump")
            .describe(
                '"dump" is a hex/ASCII listing, "bytes" a numeric array, "raw" the CS+ reply.',
            ),
        allowSfr: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Read an SFR-range address anyway. The values will not be the registers; this " +
                    "exists for diagnosing the addressing behaviour itself.",
            ),
    },
    category: "debug",
    annotations: {
        title: "CS+ Read Memory",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        try {
            const address = await resolveAddress(session, args.address as string);
            const length = args.length as number;
            const format = (args.format as string | undefined) ?? "dump";

            const sfr = classifySfrAddress(address);
            if (sfr.blocked && args.allowSfr !== true) {
                return errorResult(sfrRefusal(sfr.blocked.name, sfr.blocked.address, "read"));
            }

            const bytes = await session.readMemoryBytes(address, length);

            return jsonResult({
                address: formatAddress(address),
                requestedLength: length,
                bytesRead: bytes.length,
                ...(sfr.hint ? { hint: sfr.hint } : {}),
                ...(sfr.blocked
                    ? {
                          warning:
                              `Read from the ${sfr.blocked.name} area with allowSfr. These ` +
                              "bytes are not the peripheral registers.",
                      }
                    : {}),
                ...(format === "raw" ? { raw: await session.readMemory(address, length) } : {}),
                ...(format === "bytes" ? { bytes } : {}),
                ...(format === "dump" ? { dump: formatHexDump(address, bytes) } : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
