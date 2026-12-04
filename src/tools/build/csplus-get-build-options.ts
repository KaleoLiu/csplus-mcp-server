import { existsSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { type BuildStep, parseBolOutput } from "../../core/bol-parser.js";
import { CsCli } from "../../core/cs-cli.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_get_build_options",
    description:
        "Report the exact CC-RL tool-chain invocations for a CS+ project: compiler path, " +
        "CPU core, device file, include paths, macro definitions and the linker subcommand " +
        "file. Read directly from CS+ rather than inferred from the .mtpj XML. " +
        "By default the include paths and macros shared by every compile step are reported once " +
        "instead of repeated per file, which on a large project is the difference between a " +
        "readable answer and hundreds of identical lists.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        detail: z
            .enum(["summary", "full"])
            .optional()
            .describe(
                'Default "summary": options common to all compile steps are hoisted out and ' +
                    'each step lists only what is unique to it. "full" repeats everything ' +
                    "verbatim, which can be very large.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "build",
    annotations: {
        title: "CS+ Build Options",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

/**
 * Pull the include paths and macros every compile step shares up to the top.
 *
 * CS+ hands each source file the project's entire option set, so a 40-file
 * project repeats the same twenty include paths forty times. What actually
 * distinguishes one step from another is the handful of options that differ,
 * and that is invisible until the shared bulk is removed.
 *
 * Only compile steps are compared: the linker's own paths are not shared with
 * them and hoisting those would misreport what each step was given.
 */
export function hoistCommonOptions(steps: BuildStep[]): {
    common: { includePaths: string[]; defines: string[] };
    steps: (BuildStep & { includePaths: string[]; defines: string[] })[];
} {
    const compiles = steps.filter((s) => s.kind === "compile");
    const shared = (pick: (s: BuildStep) => string[]): Set<string> => {
        if (compiles.length === 0) return new Set();
        let acc = new Set(pick(compiles[0]));
        for (const step of compiles.slice(1)) {
            const here = new Set(pick(step));
            acc = new Set([...acc].filter((v) => here.has(v)));
        }
        return acc;
    };

    const commonIncludes = shared((s) => s.includePaths);
    const commonDefines = shared((s) => s.defines);

    return {
        common: {
            includePaths: [...commonIncludes],
            defines: [...commonDefines],
        },
        steps: steps.map((s) => ({
            ...s,
            includePaths: s.includePaths.filter((v) => !commonIncludes.has(v)),
            defines: s.defines.filter((v) => !commonDefines.has(v)),
        })),
    };
}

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
                action: "build-option-list",
                installationVersion: args.installationVersion as string | undefined,
            });

            if (result.timedOut) {
                return errorResult(
                    `Build option list timed out after ${config.timeouts.buildMs}ms.`,
                );
            }

            const bol = parseBolOutput(result.stdout);
            if (bol.steps.length === 0) {
                return errorResult(
                    "No build steps were reported. The project may have failed to load.\n" +
                        `--- console tail ---\n${result.stdout.slice(-2000)}`,
                );
            }

            if (args.detail === "full") {
                return jsonResult({
                    project: bol.project,
                    buildMode: bol.buildMode,
                    steps: bol.steps,
                    durationMs: result.durationMs,
                });
            }

            const { common, steps } = hoistCommonOptions(bol.steps);
            return jsonResult({
                project: bol.project,
                buildMode: bol.buildMode,
                common,
                steps,
                durationMs: result.durationMs,
                note:
                    'Include paths and macros listed under "common" apply to every compile ' +
                    'step; each step lists only its own additions. Pass detail:"full" for the ' +
                    "unabridged invocations.",
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
