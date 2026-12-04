import { existsSync } from "node:fs";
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
    name: "csplus_debug_start",
    description:
        "Start a CS+ debug session. Launches CS+ in the background, connects to the debug tool " +
        "configured on the project (Simulator, E1, E2, E2 Lite) and downloads the built program. " +
        "The session stays alive across tool calls, so later debug commands take milliseconds. " +
        "Build the project first.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        download: z
            .boolean()
            .optional()
            .default(true)
            .describe("Download the load module to the target after connecting."),
        debugTool: z
            .string()
            .optional()
            .describe(
                'Switch the project to this debug tool before connecting: "E2Lite", "E2", ' +
                    '"E1Serial", "E1Jtag", "E20Serial", "Simulator", "ComPort", ... ' +
                    "Omit to use whatever the project is already set to.",
            ),
        debugConfigName: z
            .string()
            .optional()
            .describe("Debug configuration name. Empty (the default) uses the project's own."),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "debug",
    annotations: {
        title: "CS+ Debug Start",
        readOnlyHint: false,
        // download defaults to true: LaunchDebugSession then reprograms the
        // target's flash with the load module, the same effect as
        // csplus_flash_program, which is marked destructive.
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const projectPath = args.projectPath as string;
        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        const session = getDebugSession(config);
        const startedAt = Date.now();

        try {
            // LaunchDebugSession connects to the debug tool and, unless blocked,
            // downloads the load module as part of the same call.
            const download = args.download !== false;
            const info = await session.start({
                projectPath,
                debugTool: args.debugTool as string | undefined,
                debugConfigName: args.debugConfigName as string | undefined,
                blockDownload: !download,
                installationVersion: args.installationVersion as string | undefined,
            });

            return jsonResult({
                ...info,
                downloaded: download,
                durationMs: Date.now() - startedAt,
                note:
                    "CS+ stays running until csplus_debug_stop. It holds the project and the " +
                    "emulator, so other tools that need them will fail until you stop it.",
            });
        } catch (err) {
            // Leave nothing half-started: a stuck CS+ holds the project lock.
            await session.stop().catch(() => {
                /* best effort */
            });
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
