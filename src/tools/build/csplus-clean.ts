import { existsSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { parseBuildOutput } from "../../core/build-output-parser.js";
import { CsCli } from "../../core/cs-cli.js";
import {
    errorResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_clean",
    description: "Remove the intermediate and output files of a CS+ for CC project build mode.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        buildMode: z.string().optional().describe('Build mode name. Defaults to "DefaultBuild".'),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "build",
    annotations: {
        title: "CS+ Clean",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const cli = new CsCli(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        try {
            const result = await cli.run({
                projectPath,
                action: "clean",
                buildMode: args.buildMode as string | undefined,
                installationVersion: args.installationVersion as string | undefined,
            });

            if (result.timedOut) {
                return errorResult(`Clean timed out after ${config.timeouts.buildMs}ms.`);
            }

            const outcome = parseBuildOutput(result.stdout);
            const summary =
                `Clean ${outcome.success ? "SUCCEEDED" : "FAILED"}\n` +
                `Projects: ${outcome.projectsSucceeded ?? "?"} succeeded, ` +
                `${outcome.projectsFailed ?? "?"} failed\n` +
                `Duration: ${result.durationMs}ms`;

            return outcome.success ? successResult(summary) : errorResult(summary);
        } catch (err) {
            return errorResult(`Clean failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    };
}
