import { existsSync } from "node:fs";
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
    name: "csplus_flash_verify",
    description:
        "Check that the program on a Renesas device matches an image file, without writing " +
        "anything. Also reports the device signature and data checksum. " +
        "It does interrupt the target: rfp-cli enters serial-programming mode, and by " +
        "default leaves the device reset after disconnecting, so a running program stops " +
        "until something releases it. Not for a product that must keep running.",
    inputSchema: {
        ...connectionSchema,
        file: z.string().describe("Image to compare against (.mot / .hex)."),
        showChecksum: z
            .boolean()
            .optional()
            .default(true)
            .describe("Also report the device checksum and signature."),
    },
    category: "flash",
    annotations: {
        title: "CS+ Flash Verify",
        // Not read-only for the same reason as csplus_flash_info: rfp-cli resets the
        // target after disconnecting by default.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const rfp = new RfpCli(config);

    return async (args) => {
        const file = args.file as string;
        if (!existsSync(file)) {
            return errorResult(`Image not found: ${file}`);
        }

        const cliArgs = [...connectionArgs(args as unknown as ConnectionOptions), "-verify"];
        if (args.showChecksum !== false) cliArgs.push("-checksum", "-sig");
        cliArgs.push(file);

        try {
            const outcome = summariseRfp(await rfp.run(cliArgs));
            const report = [
                `Verify ${outcome.success ? "MATCHED" : "FAILED"}`,
                `Image: ${file}`,
                `Device: ${args.device}   Tool: ${args.tool}`,
                `Exit code: ${outcome.exitCode}`,
                outcome.errorLines.length > 0 ? `\nErrors:\n${outcome.errorLines.join("\n")}` : "",
                // Example: rfp-cli programming the .mot gives
                // device checksum 8D3B and verifies; a CS+ debug download of the same
                // project gives FDAC and fails this check with E1000010. CS+ writes a
                // debug monitor the .mot does not contain, so a mismatch straight after
                // debugging means nothing is wrong.
                outcome.success
                    ? ""
                    : "\nNote: if a CS+ debug session downloaded to this device since it was " +
                      "last programmed, a mismatch here is expected -- CS+ writes a debug " +
                      "monitor alongside the program, which is not in the .mot. Reprogram with " +
                      "csplus_flash_program before verifying.",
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
