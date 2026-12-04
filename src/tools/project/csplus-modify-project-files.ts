import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { GENERATED_FILE_PATTERN } from "../../scripts/codegen-script.js";
import { MODIFY_FILES_BODY, type ModifyFilesResult } from "../../scripts/project-files-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { backupProjectFile, backupStamp } from "../../utils/project-backup.js";

export const definition: ToolDefinition = {
    name: "csplus_modify_project_files",
    description:
        "Add source files to a CS+ project or remove them, then save. A .c file that is not " +
        "registered in the project is never compiled, so this is what makes hand-written code " +
        "part of the build. Writes through CS+ itself and backs the project up first. Adding a " +
        "file that is already there, or removing one that is not, is reported rather than done.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        add: z
            .array(z.string())
            .optional()
            .describe(
                "Files to add. Relative paths resolve against the project folder. The file must " +
                    "already exist on disk.",
            ),
        remove: z
            .array(z.string())
            .optional()
            .describe(
                "Files to remove from the project. This unregisters them; it does not delete " +
                    "them from disk.",
            ),
        category: z
            .string()
            .optional()
            .describe(
                'Category (the project-tree folder) to file additions under, e.g. "Source ' +
                    'Files". Omit to let CS+ choose by file type.',
            ),
        allowGeneratedFiles: z
            .boolean()
            .optional()
            .describe(
                "Permit adding or removing Code Generator output (r_cg_*, r_main.c, " +
                    "r_systeminit.c). Default false, because Code Generator manages those " +
                    "itself and will put them back.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "project",
    annotations: {
        title: "CS+ Modify Project Files",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

function baseName(path: string): string {
    return path.split(/[\\/]/).pop() ?? path;
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        const projectDir = resolve(projectPath, "..");
        const absolutise = (p: string) => (isAbsolute(p) ? p : resolve(projectDir, p));
        const add = ((args.add as string[] | undefined) ?? []).map(absolutise);
        const remove = ((args.remove as string[] | undefined) ?? []).map(absolutise);

        if (add.length === 0 && remove.length === 0) {
            return errorResult('Nothing to do: give at least one path in "add" or "remove".');
        }

        // Code Generator owns these files and rewrites them on every run, so
        // hand-editing the project's view of them only creates a disagreement.
        if (args.allowGeneratedFiles !== true) {
            const generated = [...add, ...remove].filter((p) =>
                GENERATED_FILE_PATTERN.test(baseName(p)),
            );
            if (generated.length > 0) {
                return errorResult(
                    "These are Code Generator output files, which Code Generator manages " +
                        "itself:\n  " +
                        generated.map(baseName).join("\n  ") +
                        "\nRemoving one does not stop it being regenerated, and adding one by " +
                        "hand can duplicate an entry. Put your own code in your own .c file " +
                        "instead, or pass allowGeneratedFiles: true if you really mean it.",
                );
            }
        }

        const missing = add.filter((p) => !existsSync(p));
        if (missing.length > 0) {
            return errorResult(
                "These files do not exist, and adding them would store a broken reference " +
                    "that fails at build time:\n  " +
                    missing.join("\n  "),
            );
        }

        const backups = backupProjectFile(projectPath, backupStamp()).files;
        const backupNote =
            backups.length > 0 ? `\nProject files backed up:\n  ${backups.join("\n  ")}` : "";

        try {
            const outcome = await runner.run<ModifyFilesResult>({
                projectPath,
                body: MODIFY_FILES_BODY,
                args: { add, remove, category: args.category ?? null },
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok || !outcome.data) {
                return errorResult(
                    `CS+ script failed:\n${outcome.error ?? "(no traceback)"}${backupNote}`,
                );
            }

            const data = outcome.data;
            const applied = [...data.added, ...data.removed].filter((c) => c.ok);

            if (applied.length > 0 && data.saved !== true) {
                return errorResult(
                    "CS+ changed the file list but reported that saving the project failed, so " +
                        `the change is not on disk.${backupNote}`,
                );
            }

            const refused = [...data.added, ...data.removed].filter(
                (c) => !c.ok && c.note?.includes("refused"),
            );

            return jsonResult({
                added: data.added,
                removed: data.removed,
                saved: data.saved,
                fileCountBefore: data.before.length,
                fileCountAfter: data.after.length,
                backups,
                durationMs: outcome.durationMs,
                note:
                    refused.length > 0
                        ? "CS+ refused some changes; see the notes on each entry."
                        : applied.length === 0
                          ? "No change: every requested file was already in the state asked for."
                          : "Registered file list updated. Build to confirm the new files compile.",
            });
        } catch (err) {
            return errorResult(`${err instanceof Error ? err.message : String(err)}${backupNote}`);
        }
    };
}
