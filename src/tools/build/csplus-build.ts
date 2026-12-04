import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { formatBuildReport, parseBuildOutput } from "../../core/build-output-parser.js";
import { CsCli, type CsCliAction, describeAbnormalExit } from "../../core/cs-cli.js";
import {
    errorResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_build",
    description:
        "Build a CS+ for CC project with the CC-RL tool chain. Returns structured diagnostics " +
        "(file, line, Renesas message code) plus the produced artifacts. Runs headlessly; " +
        "CC-RL evaluation-period notices are filtered out.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        buildMode: z
            .string()
            .optional()
            .describe(
                'Build mode name. Defaults to "DefaultBuild". Naming a mode the project does ' +
                    "not have is an error (E0218001); it is not created from DefaultBuild.",
            ),
        rebuild: z.boolean().optional().default(false).describe("Rebuild everything."),
        clean: z
            .boolean()
            .optional()
            .default(false)
            .describe("Clean before building. Ignored when rebuild is true."),
        disablePlugins: z
            .array(z.string())
            .optional()
            .describe('Plug-in folder names not to load, e.g. ["InCarTools"].'),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "build",
    annotations: {
        title: "CS+ Build",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
    },
};

const ARTIFACT_EXT = /\.(abs|mot|hex|lib)$/i;

/**
 * List build artifacts in <projectDir>/<buildMode>.
 *
 * `since` filters out images left over from an earlier successful build: a failed
 * build does not delete them, and reporting them would suggest it had produced
 * something. A one-second tolerance covers file-system timestamp granularity.
 */
function findArtifacts(projectPath: string, buildMode: string, since?: number): string[] {
    const outDir = join(dirname(projectPath), buildMode);
    if (!existsSync(outDir)) return [];
    try {
        return readdirSync(outDir)
            .filter((f) => ARTIFACT_EXT.test(f))
            .map((f) => join(outDir, f))
            .filter((p) => {
                if (since === undefined) return true;
                try {
                    return statSync(p).mtimeMs >= since - 1000;
                } catch {
                    return false;
                }
            });
    } catch {
        return [];
    }
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const cli = new CsCli(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        const buildMode = (args.buildMode as string | undefined) ?? "DefaultBuild";
        const rebuild = (args.rebuild as boolean | undefined) ?? false;
        const clean = (args.clean as boolean | undefined) ?? false;

        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        const action: CsCliAction = rebuild ? "rebuild" : clean ? "clean-build" : "build";
        const startedAt = Date.now();

        try {
            const result = await cli.run({
                projectPath,
                action,
                buildMode: args.buildMode as string | undefined,
                disablePlugins: args.disablePlugins as string[] | undefined,
                installationVersion: args.installationVersion as string | undefined,
            });

            if (result.timedOut) {
                return errorResult(
                    `Build timed out after ${config.timeouts.buildMs}ms. ` +
                        "A stale CubeSuite+.exe process may still hold the project.",
                );
            }

            const outcome = parseBuildOutput(result.stdout);
            const artifacts = findArtifacts(projectPath, buildMode, startedAt);

            // CS+ always exits 0, so the artifact check is the second half of the
            // success test: a "successful" build that produced nothing is a failure.
            const producedImage = artifacts.some((a) => /\.(abs|hex|mot)$/i.test(a));
            const success = outcome.success && producedImage;

            const extra = [
                `Action: ${action}  Build mode: ${buildMode}  Duration: ${result.durationMs}ms`,
                artifacts.length > 0
                    ? `Artifacts written by this build:\n${artifacts.map((a) => `  ${a}`).join("\n")}`
                    : "Artifacts written by this build: (none)",
            ];
            if (outcome.success && !producedImage) {
                extra.push(
                    "WARNING: CS+ reported success but no .abs/.hex/.mot was produced. " +
                        "Treating this as a failure.",
                );
            }
            const abnormal = describeAbnormalExit(result.exitCode);
            if (abnormal) extra.push(abnormal);

            const report = formatBuildReport({ ...outcome, success }, extra);
            return success ? successResult(report) : errorResult(report);
        } catch (err) {
            return errorResult(`Build failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    };
}
