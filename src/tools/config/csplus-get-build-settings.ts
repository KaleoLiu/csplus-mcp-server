import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { READ_SETTINGS_BODY } from "../../scripts/build-settings-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_get_build_settings",
    description:
        "Read the build settings of a CS+ project's active build mode: include paths, macro " +
        "definitions, library files, additional compiler/linker options and output folders. " +
        "Read straight from CS+, so it reflects what a build would actually use.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        buildMode: z
            .string()
            .optional()
            .describe(
                "Build mode to read. Defaults to the project's current one. " +
                    "Naming a mode that does not exist creates it from DefaultBuild.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "config",
    annotations: {
        title: "CS+ Get Build Settings",
        // Not actually read-only: when buildMode is given, READ_SETTINGS_BODY
        // calls build.ChangeBuildMode() to read that mode's settings and never
        // switches back, so a call can leave the project on a different active
        // build mode than it found.
        readOnlyHint: false,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        try {
            const outcome = await runner.run<{ settings: unknown }>({
                projectPath: args.projectPath as string,
                body: READ_SETTINGS_BODY,
                args: { buildMode: args.buildMode ?? null },
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok) {
                return errorResult(`CS+ script failed:\n${outcome.error ?? "(no traceback)"}`);
            }
            return jsonResult({ ...outcome.data, durationMs: outcome.durationMs });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
