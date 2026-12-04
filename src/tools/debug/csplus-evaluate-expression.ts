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
    name: "csplus_evaluate_expression",
    description:
        "Read or write a C expression in an open CS+ debug session -- a variable, a struct " +
        "member, a dereference. Also reports the variable's type and size. The target must be " +
        "halted and the program must have been built with debug information.",
    inputSchema: {
        expression: z.string().describe('C expression, e.g. "counter", "cfg.mode" or "*ptr".'),
        setValue: z
            .number()
            .optional()
            .describe("When given, write this value instead of just reading."),
        valueType: z
            .enum(["int", "float"])
            .optional()
            .default("int")
            .describe("How to interpret the expression's value."),
        includeTypeInfo: z
            .boolean()
            .optional()
            .default(true)
            .describe("Also report the declared type and size in bytes."),
    },
    category: "debug",
    annotations: {
        title: "CS+ Evaluate Expression",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const expression = args.expression as string;
        const isFloat = (args.valueType as string | undefined) === "float";
        const setValue = args.setValue as number | undefined;

        try {
            if (setValue !== undefined) {
                if (isFloat) await session.setExpressionFloat(expression, setValue);
                else await session.setExpressionInt(expression, setValue);
            }

            const value = isFloat
                ? await session.getExpressionFloat(expression)
                : await session.getExpressionInt(expression);

            const result: Record<string, unknown> = {
                expression,
                value,
                ...(isFloat ? {} : { valueHex: `0x${value.toString(16).toUpperCase()}` }),
                ...(setValue !== undefined ? { wrote: setValue } : {}),
            };

            if (args.includeTypeInfo !== false) {
                // Type and size are separate commands and can fail for expressions
                // that are not plain variables; that is not fatal.
                try {
                    result.type = await session.getVariableType(expression);
                } catch {
                    result.type = null;
                }
                try {
                    result.sizeBytes = await session.getVariableSize(expression);
                } catch {
                    result.sizeBytes = null;
                }
            }

            if (setValue !== undefined && value !== setValue) {
                result.warning =
                    "The value read back differs from the value written; the target may have " +
                    "modified it, or the expression may not be assignable.";
            }

            return jsonResult(result);
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
