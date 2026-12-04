import { existsSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { MODIFY_SETTINGS_BODY } from "../../scripts/build-settings-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { backupProjectFile, backupStamp } from "../../utils/project-backup.js";

export const definition: ToolDefinition = {
    name: "csplus_modify_build_settings",
    description:
        "Change the build settings of a CS+ project's active build mode: add or remove include " +
        "paths, macro definitions and library files, or set additional compiler/linker options. " +
        "Writes through CS+ itself (never by editing the .mtpj XML) and takes a backup of the " +
        "project file first. Additions and removals are idempotent.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        buildMode: z
            .string()
            .optional()
            .describe("Build mode to modify. Defaults to the project's current one."),
        addIncludePaths: z
            .array(z.string())
            .optional()
            .describe(
                "Include paths to add. Relative paths are resolved by CS+ against the project.",
            ),
        removeIncludePaths: z.array(z.string()).optional().describe("Include paths to remove."),
        addDefines: z
            .array(z.string())
            .optional()
            .describe('Macros to add, as "NAME" or "NAME=VALUE".'),
        removeDefines: z.array(z.string()).optional().describe("Macros to remove."),
        addLibraryFiles: z.array(z.string()).optional().describe("Library files to add."),
        removeLibraryFiles: z.array(z.string()).optional().describe("Library files to remove."),
        compileAdditionalOptions: z
            .string()
            .optional()
            .describe("Replace the compiler's additional-options string."),
        linkAdditionalOptions: z
            .string()
            .optional()
            .describe("Replace the linker's additional-options string."),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "config",
    annotations: {
        title: "CS+ Modify Build Settings",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

interface ModifyResult {
    before?: unknown;
    after?: unknown;
    changed?: string[];
    saved?: boolean | null;
    error?: string;
}

const LIST_KEYS = [
    "addIncludePaths",
    "removeIncludePaths",
    "addDefines",
    "removeDefines",
    "addLibraryFiles",
    "removeLibraryFiles",
] as const;

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        const scriptArgs: Record<string, unknown> = {
            buildMode: args.buildMode ?? null,
            compileAdditionalOptions: args.compileAdditionalOptions ?? null,
            linkAdditionalOptions: args.linkAdditionalOptions ?? null,
        };
        for (const key of LIST_KEYS) scriptArgs[key] = args[key] ?? [];

        const hasWork =
            LIST_KEYS.some((k) => (args[k] as string[] | undefined)?.length) ||
            args.compileAdditionalOptions !== undefined ||
            args.linkAdditionalOptions !== undefined;
        if (!hasWork) {
            return errorResult(
                "Nothing to do: give at least one add/remove list or an additional-options string.",
            );
        }

        // Back up before CS+ rewrites the project. project.Save() also rewrites the
        // sibling .rcpe, so every copy taken is reported, not just the .mtpj.
        const backup = backupProjectFile(projectPath, backupStamp()).files;
        const backupNote =
            backup.length > 0 ? `\nProject files backed up:\n  ${backup.join("\n  ")}` : "";

        try {
            const outcome = await runner.run<ModifyResult>({
                projectPath,
                body: MODIFY_SETTINGS_BODY,
                args: scriptArgs,
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok) {
                return errorResult(
                    `CS+ script failed:\n${outcome.error ?? "(no traceback)"}` +
                        (backup ? `\nProject file backup: ${backup}` : ""),
                );
            }

            const data = outcome.data ?? {};
            if (data.error) {
                return errorResult(`${data.error}${backup ? `\nBackup: ${backup}` : ""}`);
            }

            if (data.changed?.length && data.saved !== true) {
                return errorResult(
                    "CS+ applied the changes but reported that saving the project failed. " +
                        `Restore from the backups if the project looks wrong:${backupNote}`,
                );
            }

            return jsonResult({
                changed: data.changed ?? [],
                saved: data.saved ?? false,
                backup,
                before: data.before,
                after: data.after,
                durationMs: outcome.durationMs,
                note:
                    data.changed?.length === 0
                        ? "No change: the requested settings were already in effect."
                        : undefined,
            });
        } catch (err) {
            return errorResult(
                `${err instanceof Error ? err.message : String(err)}` +
                    (backup ? `\nProject file backup: ${backup}` : ""),
            );
        }
    };
}
