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
 * Every peripheral register the device defines, with its current value.
 *
 * This matters more on RL78 than it sounds. csplus_read_memory cannot read the
 * SFR range at all -- it returns plausible wrong values, which is why the address
 * guards refuse it outright -- and the expression evaluator, which does work,
 * needs the exact name. So "what is this register called on this device?" was a
 * question answerable only by grepping iodefine.h, and one round trip per name
 * after that.
 *
 * `debugger.GetIORList` answers both at once: the names, and what they hold right
 * now. Categories group them by peripheral, so a single call can snapshot just
 * the ADC or just the ports.
 */

const MAX_REGISTERS = 400;

export const definition: ToolDefinition = {
    name: "csplus_list_sfr",
    description:
        "List the peripheral registers (SFR/IOR) this device defines, with their current " +
        "values, addresses and sizes. Answers both 'what is the register called' and 'what does " +
        "it hold', which matters because csplus_read_memory cannot read the SFR range and the " +
        "expression evaluator needs exact names. Filter by peripheral category or by name to " +
        "snapshot one block of registers at once. Needs an open debug session.",
    inputSchema: {
        category: z
            .string()
            .optional()
            .describe(
                'Peripheral category as CS+ groups them, e.g. "ADC" or "PORT". Omit for every ' +
                    "register the device has, then read the categories off the result.",
            ),
        nameContains: z
            .string()
            .optional()
            .describe(
                'Keep only registers whose name contains this, case-insensitively -- "PM" for ' +
                    "the port mode registers, say. Filtered here, so the total still describes " +
                    "the whole device.",
            ),
        limit: z
            .number()
            .int()
            .positive()
            .max(MAX_REGISTERS)
            .optional()
            .default(100)
            .describe("Maximum registers to return. The total is reported in full."),
    },
    category: "debug",
    annotations: {
        title: "CS+ List Peripheral Registers",
        readOnlyHint: true,
        idempotentHint: false,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const nameContains = (args.nameContains as string | undefined)?.toLowerCase();
        const limit = (args.limit as number | undefined) ?? 100;

        try {
            const all = await session.iorList(args.category as string | undefined);
            const matching = nameContains
                ? all.filter((r) => r.name.toLowerCase().includes(nameContains))
                : all;

            if (all.length === 0) {
                return errorResult(
                    (args.category
                        ? `No registers in category "${args.category}". `
                        : "The device reported no peripheral registers. ") +
                        "Categories are CS+'s own names for the peripheral blocks -- call " +
                        "without a category to see which exist.",
                );
            }

            const categories = [...new Set(all.map((r) => r.category).filter(Boolean))].sort();

            return jsonResult({
                total: all.length,
                matched: matching.length,
                categories,
                registers: matching.slice(0, limit),
                ...(matching.length > limit
                    ? {
                          truncated:
                              `Showing ${limit} of ${matching.length}. Narrow with category or ` +
                              "nameContains.",
                      }
                    : {}),
                note:
                    "Values are a snapshot from when this ran. To read one register again, use " +
                    "csplus_evaluate_expression with its name -- not csplus_read_memory, which " +
                    "cannot reach the SFR range.",
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
