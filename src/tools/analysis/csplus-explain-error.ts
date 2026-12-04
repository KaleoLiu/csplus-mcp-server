import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    catalogueSize,
    extractCodes,
    lookupMessage,
    severityOf,
} from "../../core/message-catalogue.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_explain_error",
    description:
        "Explain Renesas message codes (E0520029, W0561520, E1710124, ...) using the official " +
        "CS+ and CC-RL message manuals: the message text, what causes it and what to do about " +
        "it. Accepts explicit codes or a pasted block of build/console output to scan.",
    inputSchema: {
        codes: z
            .array(z.string())
            .optional()
            .describe('Message codes to explain, e.g. ["E0520029", "W0561520"].'),
        text: z.string().optional().describe("Build or console output to scan for message codes."),
    },
    category: "analysis",
    annotations: {
        title: "CS+ Explain Error",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

export function createHandler(_config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const explicit = (args.codes as string[] | undefined) ?? [];
        const scanned = args.text ? extractCodes(args.text as string) : [];

        // Preserve caller order, then discovery order, without duplicates.
        const codes = [...new Set([...explicit.map((c) => c.trim().toUpperCase()), ...scanned])];

        if (codes.length === 0) {
            return errorResult(
                "No message code given. Pass `codes`, or `text` containing output to scan " +
                    "(codes look like E0520029 or W0561520).",
            );
        }

        const known: unknown[] = [];
        const unknown: string[] = [];

        for (const code of codes) {
            const entry = lookupMessage(code);
            if (!entry) {
                unknown.push(code);
                continue;
            }
            known.push({
                code: entry.code,
                severity: severityOf(entry.code),
                origin: entry.origin,
                message: entry.message,
                explanation: entry.explanation ?? null,
                action: entry.action ?? null,
            });
        }

        return jsonResult({
            explained: known,
            ...(unknown.length > 0
                ? {
                      unknown,
                      unknownNote:
                          "Not in the catalogue. It may come from a tool chain whose manual " +
                          "has not been extracted (only CS+ and CC-RL are indexed), or the " +
                          "code may be misread.",
                  }
                : {}),
            catalogueEntries: catalogueSize(),
            note:
                'Quoted placeholders such as " character string " or " N " are where the ' +
                "tool substitutes the actual name or number at build time.",
        });
    };
}
