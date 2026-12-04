import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    type ConnectionOptions,
    connectionArgs,
    connectionSchema,
    RfpCli,
    summariseRfp,
} from "../../core/rfp-cli.js";
import {
    errorResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_flash_erase",
    description:
        "Erase all flash blocks on a Renesas device through an attached emulator. " +
        "This destroys the program currently on the target.",
    inputSchema: {
        ...connectionSchema,
        eraseChip: z
            .boolean()
            .optional()
            .default(false)
            .describe("Also clear flash options, not just the blocks."),
    },
    category: "flash",
    annotations: {
        title: "CS+ Flash Erase",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const rfp = new RfpCli(config);

    return async (args) => {
        const cliArgs = [
            ...connectionArgs(args as unknown as ConnectionOptions),
            args.eraseChip ? "-erase-chip" : "-erase",
        ];

        try {
            const outcome = summariseRfp(await rfp.run(cliArgs));
            const report = [
                `Erase ${outcome.success ? "SUCCEEDED" : "FAILED"}`,
                `Device: ${args.device}   Tool: ${args.tool}`,
                `Exit code: ${outcome.exitCode}`,
                outcome.errorLines.length > 0 ? `\nErrors:\n${outcome.errorLines.join("\n")}` : "",
                `\n--- rfp-cli output ---\n${outcome.output || "(empty)"}`,
            ]
                .filter((s) => s !== "")
                .join("\n");

            return outcome.success ? successResult(report) : errorResult(report);
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
