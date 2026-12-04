import { existsSync } from "node:fs";
import { extname } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { GENERATED_FILE_PATTERN } from "../../scripts/codegen-script.js";
import { LIST_FILES_BODY, type ProjectFileListing } from "../../scripts/project-files-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_list_project_files",
    description:
        "List the source files registered in a CS+ project -- the files it will actually " +
        "compile. Read from CS+ itself, and each one is marked as hand-written or Code " +
        "Generator output, since regenerating rewrites the latter wholesale. Files sitting in " +
        "the project folder but never added to the project are not built and do not appear here.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "project",
    annotations: {
        title: "CS+ List Project Files",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

/** Grouping that matches how the files are actually treated, not their extension. */
function classify(path: string): "generated" | "source" | "header" | "assembly" | "other" {
    const name = path.split(/[\\/]/).pop() ?? path;
    if (GENERATED_FILE_PATTERN.test(name)) return "generated";
    switch (extname(name).toLowerCase()) {
        case ".c":
        case ".cpp":
            return "source";
        case ".h":
        case ".hpp":
            return "header";
        case ".asm":
        case ".s":
            return "assembly";
        default:
            return "other";
    }
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        try {
            const outcome = await runner.run<ProjectFileListing>({
                projectPath,
                body: LIST_FILES_BODY,
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok || !outcome.data) {
                return errorResult(`CS+ script failed:\n${outcome.error ?? "(no traceback)"}`);
            }

            const { files, missing, projectDir } = outcome.data;
            const byKind: Record<string, string[]> = {};
            for (const file of files) {
                const kind = classify(file);
                const list = byKind[kind];
                if (list) list.push(file);
                else byKind[kind] = [file];
            }

            return jsonResult({
                projectDir,
                fileCount: files.length,
                byKind,
                missing,
                durationMs: outcome.durationMs,
                note:
                    missing.length > 0
                        ? `${missing.length} file(s) are registered in the project but not on ` +
                          "disk. The build will fail on them until they are restored or removed " +
                          "with csplus_modify_project_files."
                        : undefined,
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
