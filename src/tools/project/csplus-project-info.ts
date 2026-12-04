import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_project_info",
    description:
        "Inspect a CS+ for CC project (.mtpj): microcontroller, project kind, registered " +
        "source files, and subprojects. Runs headlessly inside CS+ via its Python console.",
    inputSchema: {
        projectPath: z
            .string()
            .describe('Absolute path to the CS+ project file (e.g. "C:\\\\work\\\\app.mtpj").'),
        installationVersion: z
            .string()
            .optional()
            .describe("Specific CS+ installation to use. Defaults to the configured one."),
    },
    category: "project",
    annotations: {
        title: "CS+ Project Info",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

/**
 * IronPython 2.7 body. `project.Information()` lists the project/subproject files
 * and `project.File.Information()` lists registered sources; both also echo to the
 * console, which is harmless because only the marked payload is parsed.
 */
const BODY = `
def _strings(getter):
    try:
        return [str(x) for x in getter()]
    except:
        return []

def _prop(get):
    try:
        return str(get())
    except:
        return None

return {
    "name": _prop(lambda: project.Name),
    "path": _prop(lambda: project.Path),
    "device": _prop(lambda: project.Device),
    "kind": _prop(lambda: project.Kind),
    "nickname": _prop(lambda: project.Nickname),
    "isOpen": bool(project.IsOpen),
    "buildToolVersion": _prop(lambda: build.Version),
    "projectFiles": _strings(project.Information),
    "sourceFiles": _strings(project.File.Information),
}
`;

export interface ProjectInfo {
    name: string | null;
    path: string | null;
    device: string | null;
    kind: string | null;
    nickname: string | null;
    isOpen: boolean;
    buildToolVersion: string | null;
    projectFiles: string[];
    sourceFiles: string[];
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        const installationVersion = args.installationVersion as string | undefined;

        try {
            const outcome = await runner.run<ProjectInfo>({
                projectPath,
                body: BODY,
                installationVersion,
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
