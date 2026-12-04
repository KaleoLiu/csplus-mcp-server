import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import type { BuildStep } from "../../core/bol-parser.js";
import { BuildOptionsCache } from "../../core/build-options-cache.js";
import { type Diagnostic, parseDiagnostics } from "../../core/build-output-parser.js";
import {
    errorResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { ProcessRunner } from "../../utils/process-runner.js";

export const definition: ToolDefinition = {
    name: "csplus_check_syntax",
    description:
        "Compile one or more source files with CC-RL directly, without starting CS+, and " +
        "report diagnostics. Much faster than a full build (sub-second per file after the " +
        "first call) because the project's real compiler flags are cached.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        files: z
            .array(z.string())
            .describe(
                "Source files to check. Absolute, or relative to the project folder. " +
                    "They need not be registered in the project.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "build",
    annotations: {
        title: "CS+ Check Syntax",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

const ASM_EXT = /\.(asm|s)$/i;

/** Pick the build step whose sources match this file's kind (C vs assembly). */
function stepForFile(steps: BuildStep[], file: string): BuildStep | undefined {
    const wantAsm = ASM_EXT.test(file);
    const candidates = steps.filter((s) => s.kind === "compile" || s.kind === "assemble");
    return (
        candidates.find((s) => s.sources.some((src) => ASM_EXT.test(src) === wantAsm)) ??
        candidates[0]
    );
}

/**
 * Rebuild the CC-RL command line for a single file: drop the original source list
 * and redirect object output to a scratch folder so nothing in the project changes.
 */
function argsForFile(step: BuildStep, file: string, objDir: string): string[] {
    const args = step.args.filter((a) => !step.sources.includes(a) && !a.startsWith("-obj_path="));
    args.push(`-obj_path=${objDir}`);
    if (!args.includes("-c")) args.push("-c");
    args.push(file);
    return args;
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const cache = new BuildOptionsCache(config);
    const processRunner = new ProcessRunner();

    return async (args) => {
        const projectPath = args.projectPath as string;
        const files = args.files as string[];
        const installationVersion = args.installationVersion as string | undefined;

        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }
        if (!Array.isArray(files) || files.length === 0) {
            return errorResult("No files given.");
        }

        const projectDir = dirname(projectPath);

        try {
            const bol = await cache.get(projectPath, installationVersion);
            if (bol.steps.length === 0) {
                return errorResult(
                    "Could not determine compiler flags for this project (no build steps reported).",
                );
            }

            const scratch = await mkdtemp(join(tmpdir(), "csplus-syntax-"));
            const perFile: Array<{ file: string; diagnostics: Diagnostic[]; ok: boolean }> = [];

            try {
                for (const given of files) {
                    const abs = isAbsolute(given) ? given : join(projectDir, given);
                    if (!existsSync(abs)) {
                        perFile.push({
                            file: given,
                            ok: false,
                            diagnostics: [
                                {
                                    severity: "error",
                                    code: "MCP00001",
                                    message: `File not found: ${abs}`,
                                },
                            ],
                        });
                        continue;
                    }

                    // CC-RL resolves -I entries relative to the working directory,
                    // so run from the project folder and pass a relative source path.
                    const rel = relative(projectDir, abs) || abs;
                    const step = stepForFile(bol.steps, rel);
                    if (!step) {
                        perFile.push({
                            file: rel,
                            ok: false,
                            diagnostics: [
                                {
                                    severity: "error",
                                    code: "MCP00002",
                                    message: "No compile step in this project matches the file.",
                                },
                            ],
                        });
                        continue;
                    }

                    const result = await processRunner.run(
                        step.tool,
                        argsForFile(step, rel, scratch),
                        {
                            cwd: projectDir,
                            timeoutMs: config.timeouts.processDefaultMs,
                            codepage: config.consoleCodepage,
                        },
                    );

                    const { diagnostics } = parseDiagnostics(`${result.stdout}\n${result.stderr}`);
                    perFile.push({
                        file: rel,
                        diagnostics,
                        // ccrl.exe, unlike CS+, does return a meaningful exit code.
                        ok: result.exitCode === 0,
                    });
                }
            } finally {
                await rm(scratch, { recursive: true, force: true }).catch(() => {
                    /* best effort */
                });
            }

            const allDiagnostics = perFile.flatMap((f) => f.diagnostics);
            const errors = allDiagnostics.filter((d) => d.severity === "error");
            const warnings = allDiagnostics.filter((d) => d.severity === "warning");
            const ok = perFile.every((f) => f.ok) && errors.length === 0;

            const lines = [
                `Syntax check ${ok ? "PASSED" : "FAILED"}`,
                `Files: ${perFile.length}   Errors: ${errors.length}   Warnings: ${warnings.length}`,
            ];
            for (const f of perFile) {
                if (f.diagnostics.length === 0) {
                    lines.push(`  ${f.file}: ok`);
                    continue;
                }
                lines.push(`  ${f.file}:`);
                for (const d of f.diagnostics) {
                    lines.push(`    ${d.line ?? 0}: ${d.severity} ${d.code}: ${d.message}`);
                }
            }

            return ok ? successResult(lines.join("\n")) : errorResult(lines.join("\n"));
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
