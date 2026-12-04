import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { readGenerateMode } from "../../core/codegen-guard.js";
import { parseCodeGeneratorConfig } from "../../core/peripheral-config.js";
import { ScriptRunner } from "../../core/script-runner.js";
import {
    CODEGEN_BODY,
    type CodegenScriptArgs,
    type CodegenScriptResult,
    crossCheckGate,
    evaluateGate,
    GENERATED_FILE_PATTERN,
    type GenerationReport,
    readExpectedDevice,
} from "../../scripts/codegen-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { resolveInstallation } from "../../utils/path-resolver.js";
import { backupGeneratedSources, backupStamp } from "../../utils/project-backup.js";

export const definition: ToolDefinition = {
    name: "csplus_generate_code",
    description:
        "Run the CS+ Code Generator headlessly, turning the project's peripheral settings into " +
        "r_cg_*.c/h, r_systeminit.c and r_main.c. This rewrites every generated file: in Merge " +
        "mode only the text between the user-code markers survives, and in Overwrite mode not " +
        "even that. Copies of the current sources are taken first. Generation is refused unless " +
        "the code-generator engine independently reports the same MCU the project file declares, " +
        "because an unloaded engine emits wrong-register code without reporting any error. " +
        "Use dryRun to see the engine state and the safety verdict without writing anything.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        dryRun: z
            .boolean()
            .optional()
            .describe(
                "Report the engine state and the safety verdict but do not generate. Default false.",
            ),
        backup: z
            .boolean()
            .optional()
            .describe("Copy the current generated sources to *.<stamp>.bak first. Default true."),
        allowOverwriteMode: z
            .boolean()
            .optional()
            .describe(
                "Permit generation when the project's output mode is Overwrite, where code " +
                    "inside the user-code markers is destroyed too. Default false.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "codegen",
    annotations: {
        title: "CS+ Generate Code",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

/** The stage that must succeed before any later stage means anything. */
const CRITICAL_STAGES = new Set([1, 2, 3, 4, 5, 7]);

/**
 * Say what the run actually did.
 *
 * Code Generator rewrites every file it owns on every run and stamps the date
 * into each header, so "12 files rewritten" is the normal result even when
 * nothing changed. Reporting that without comment invites the reader to think
 * their edit had a sweeping effect when it had none.
 */
function describeOutcome(gen: GenerationReport): string | undefined {
    if (gen.created.length === 0 && gen.changedBeyondHeader.length === 0) {
        return (
            "No generated file's contents changed -- the sources already matched the settings. " +
            "Code Generator rewrites every file it owns on each run, but the output is " +
            "deterministic, so a no-op regeneration reproduces them byte for byte apart from " +
            "the header date stamp."
        );
    }
    if (gen.changed.length > gen.changedBeyondHeader.length + gen.created.length) {
        return (
            `${gen.changedBeyondHeader.length} file(s) changed for a real reason; the rest ` +
            "differ only in the header date stamp that every run rewrites."
        );
    }
    return undefined;
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        const dryRun = args.dryRun === true;
        const wantBackup = args.backup !== false;

        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        let projectText: string;
        try {
            projectText = readFileSync(projectPath, "utf-8");
        } catch (err) {
            return errorResult(
                `Could not read the project file: ${err instanceof Error ? err.message : err}`,
            );
        }

        let expected: ReturnType<typeof readExpectedDevice>;
        try {
            const cg = parseCodeGeneratorConfig(projectText);
            expected = readExpectedDevice(projectText, cg.deviceFamily);
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }

        // Overwrite mode destroys user code inside the markers as well, so it needs
        // saying out loud rather than discovering afterwards. See CLAUDE.md 1.2.
        const generateMode = readGenerateMode(projectText);
        if (!dryRun && generateMode.mode === "Overwrite" && args.allowOverwriteMode !== true) {
            return errorResult(
                "This project's Code Generator output mode is Overwrite. Regenerating replaces " +
                    "each file wholesale -- code between the user-code markers is lost as well, " +
                    "which is not true in Merge mode. Move your code into your own .c files, " +
                    "switch the project to Merge, or pass allowOverwriteMode: true to proceed.",
            );
        }

        const sourceDir = dirname(projectPath);
        let backups: string[] = [];
        if (!dryRun && wantBackup) {
            const result = backupGeneratedSources(sourceDir, backupStamp(), (n) =>
                GENERATED_FILE_PATTERN.test(n),
            );
            backups = result.files;
            if (Object.keys(result.errors).length > 0) {
                return errorResult(
                    "Refusing to generate: some generated sources could not be backed up.\n" +
                        Object.entries(result.errors)
                            .map(([f, e]) => `  ${f}: ${e}`)
                            .join("\n"),
                );
            }
        }

        const restoreHint =
            backups.length > 0
                ? `\nBackups taken before generating (strip the ".<stamp>.bak" suffix to restore):\n  ${backups.join("\n  ")}`
                : "";

        const scriptArgs: CodegenScriptArgs = {
            csRoot: resolveInstallation(config, args.installationVersion as string | undefined)
                .basePath,
            generate: !dryRun,
            expectMcu: expected.mcu,
            expectFamily: expected.family,
        };

        try {
            const outcome = await runner.run<CodegenScriptResult>({
                projectPath,
                body: CODEGEN_BODY,
                args: scriptArgs,
                installationVersion: args.installationVersion as string | undefined,
                timeoutMs: config.timeouts.scriptMs,
            });

            if (!outcome.ok || !outcome.data) {
                return errorResult(
                    `The Code Generator bootstrap failed:\n${outcome.error ?? "(no traceback)"}${restoreHint}`,
                );
            }

            const data = outcome.data;
            const failedStages = (data.stages ?? []).filter(
                (s) => !s.ok && CRITICAL_STAGES.has(s.n),
            );
            const verdict = evaluateGate(expected, data.facts);
            const disagreement = crossCheckGate(verdict, data.scriptSafeToGenerate === true);

            if (disagreement) {
                return errorResult(`${disagreement}${restoreHint}`);
            }

            if (failedStages.length > 0) {
                return errorResult(
                    "The Code Generator engine could not be brought up inside CS+.\n" +
                        failedStages
                            .map((s) => `  stage ${s.n} (${s.stage}): ${s.error ?? "failed"}`)
                            .join("\n") +
                        restoreHint,
                );
            }

            if (!verdict.passed) {
                return errorResult(
                    "Refusing to generate: the engine is not correctly populated, and in that " +
                        "state Generate() silently emits code built from the wrong register " +
                        "model.\n" +
                        verdict.checks
                            .filter((c) => !c.ok)
                            .map(
                                (c) =>
                                    `  ${c.name}: expected ${c.expected}, engine said ${c.actual}\n      ${c.why}`,
                            )
                            .join("\n") +
                        restoreHint,
                );
            }

            const gen = data.generation;
            if (gen?.error) {
                return errorResult(
                    `Generate() raised inside CS+:\n${gen.error}\nGenerated files may be in a ` +
                        `half-written state.${restoreHint}`,
                );
            }

            return jsonResult({
                generated: !dryRun,
                generateMode: generateMode.mode,
                device: {
                    declared: expected,
                    engine: {
                        mcu: data.facts.mcuName,
                        chip: data.facts.chipName,
                        family: data.facts.deviceFamily,
                        compiler: data.facts.compiler,
                        modules: data.facts.moduleCount,
                    },
                },
                safetyGate: verdict,
                peripherals: data.facts.modules,
                files: gen
                    ? {
                          dir: gen.dir,
                          created: gen.created,
                          rewritten: gen.changed,
                          changedBeyondHeader: gen.changedBeyondHeader,
                          unchanged: gen.unchanged,
                          removed: gen.removed,
                      }
                    : null,
                backups,
                notes: data.notes,
                durationMs: outcome.durationMs,
                note: dryRun
                    ? "Dry run: nothing was written. The safety gate passed, so a real run would generate."
                    : gen
                      ? describeOutcome(gen)
                      : undefined,
            });
        } catch (err) {
            return errorResult(`${err instanceof Error ? err.message : String(err)}${restoreHint}`);
        }
    };
}
