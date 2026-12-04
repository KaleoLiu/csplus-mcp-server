import { existsSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { CHANGE_BUILD_MODE_BODY } from "../../scripts/build-settings-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { backupProjectFile, backupStamp } from "../../utils/project-backup.js";

export const definition: ToolDefinition = {
    name: "csplus_change_build_mode",
    description:
        "Switch the active build mode of a CS+ project and its subprojects. A mode that does " +
        "not exist yet is created from DefaultBuild. The project file is backed up first.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        buildMode: z
            .string()
            .describe('Build mode to switch to, e.g. "DefaultBuild" or "Release".'),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "config",
    annotations: {
        title: "CS+ Change Build Mode",
        readOnlyHint: false,
        // CHANGE_BUILD_MODE_BODY calls project.Save() unconditionally on success,
        // so this always rewrites the project file -- same class of change as
        // csplus_modify_build_settings, which is correctly marked destructive.
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        const buildMode = args.buildMode as string;

        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        const backup = backupProjectFile(projectPath, backupStamp()).files;

        try {
            const outcome = await runner.run<{
                changed: boolean;
                saved: boolean;
                buildMode: string;
            }>({
                projectPath,
                body: CHANGE_BUILD_MODE_BODY,
                args: { buildMode },
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok) {
                return errorResult(`CS+ script failed:\n${outcome.error ?? "(no traceback)"}`);
            }
            if (!outcome.data?.changed) {
                return errorResult(
                    `CS+ refused to change to build mode "${buildMode}".` +
                        (backup.length > 0 ? `\nBackups:\n  ${backup.join("\n  ")}` : ""),
                );
            }

            return jsonResult({ ...outcome.data, backup, durationMs: outcome.durationMs });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
