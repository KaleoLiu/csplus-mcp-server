import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { readGenerateMode } from "../../core/codegen-guard.js";
import {
    DMAC_VOCABULARIES,
    dmacCreateRegisterWrites,
    hasDmac,
    switchDmacOff,
    switchDmacOn,
} from "../../core/dmac-enable.js";
import { parseCodeGeneratorConfig } from "../../core/peripheral-config.js";
import {
    clearModuleFunctionUsage,
    indexSettings,
    settingPath,
} from "../../core/peripheral-write.js";
import { ScriptRunner } from "../../core/script-runner.js";
import {
    CODEGEN_BODY,
    type CodegenScriptArgs,
    type CodegenScriptResult,
    crossCheckGate,
    evaluateGate,
    GENERATED_FILE_PATTERN,
    readExpectedDevice,
} from "../../scripts/codegen-script.js";
import {
    ENABLE_BODY,
    type EnableResult,
    GENERATE_AND_REGISTER_BODY,
} from "../../scripts/peripheral-enable-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { resolveInstallation } from "../../utils/path-resolver.js";
import {
    backupGeneratedSources,
    backupProjectFile,
    backupStamp,
} from "../../utils/project-backup.js";

export const definition: ToolDefinition = {
    name: "csplus_enable_peripheral",
    description:
        "Switch a Code Generator peripheral on (or off) in a CS+ project, generate its driver " +
        "sources, and register them in the project so they are compiled. A peripheral that has " +
        "never been configured has no settings at all; enabling it creates them at their " +
        "defaults, after which csplus_set_peripheral_config can change any of them. Backs up " +
        "the project and the generated sources first. Verified on all twelve RL78/G13 " +
        "peripherals. DMAC is switched in the project file instead, because it has no macro " +
        "for the engine to use, and its switch is spelled differently on different parts -- " +
        "the tool tries each spelling and reports which one this part took, so it needs to " +
        "generate and cannot run with generate:false.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        peripherals: z
            .array(z.string())
            .min(1)
            .describe(
                'Peripheral names as the device declares them, e.g. ["ADC", "WDT", "Serial"]. ' +
                    "Read csplus_peripheral_settings for the list this device has.",
            ),
        enable: z
            .boolean()
            .optional()
            .describe(
                "False switches the peripherals off instead: the Create call is dropped from " +
                    "r_systeminit.c and the driver files are unregistered from the project, " +
                    "but the settings are kept so switching back on restores them. Default true.",
            ),
        generate: z
            .boolean()
            .optional()
            .describe(
                "Run Code Generator afterwards, which is what actually writes the sources. " +
                    "Default true; false leaves the project and its code disagreeing.",
            ),
        registerFiles: z
            .boolean()
            .optional()
            .describe(
                "Add newly generated files to the project's source list. Default true -- " +
                    "generation writes them to disk but does not register them, so without " +
                    "this they are never compiled.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "codegen",
    annotations: {
        title: "CS+ Enable Peripheral",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

/** The one peripheral the engine cannot switch, because it has no macro. */
function isDmac(name: string): boolean {
    return name.trim().toUpperCase() === "DMAC";
}

interface DmacOutcome {
    switched: "on" | "off" | "failed";
    /** Which spelling of the switch this part accepted, once one has generated. */
    vocabulary: string | null;
    registerWrites: number;
    triedVocabularies?: string[];
}

/** Count the settings each peripheral has, so the caller can see what appeared. */
function settingCounts(projectText: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const location of indexSettings(projectText)) {
        const top = location.path[0] ?? settingPath(location);
        out[top] = (out[top] ?? 0) + 1;
    }
    return out;
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        const peripherals = args.peripherals as string[];
        const generate = args.generate !== false;
        const wantsDmac = peripherals.some(isDmac);
        let dmac: DmacOutcome | undefined;

        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        // Which spelling of DMAC's switch a part accepts is only visible in the
        // generated driver: the wrong one is kept, saved and compiled without
        // complaint. With nothing generated there is nothing to judge by, so
        // this refuses rather than writing whichever is most often right.
        if (wantsDmac && args.enable !== false && !generate) {
            return errorResult(
                "DMAC cannot be switched on with generate:false. It has no macro, so it is " +
                    "switched by writing the project file, and the switch is spelled " +
                    "differently on different parts (Operation / MODULE_USED / " +
                    "DMA_MODULE_USED). A part keeps the wrong spelling silently and generates " +
                    "an empty R_DMAC0_Create, so the only way to know which one this part " +
                    "takes is to generate and look. Re-run without generate:false.",
            );
        }

        let before: string;
        try {
            before = readFileSync(projectPath, "utf-8");
        } catch (err) {
            return errorResult(
                `Could not read the project file: ${err instanceof Error ? err.message : err}`,
            );
        }

        let expected: ReturnType<typeof readExpectedDevice>;
        try {
            const cg = parseCodeGeneratorConfig(before);
            expected = readExpectedDevice(before, cg.deviceFamily);
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }

        // Overwrite mode destroys code inside the user-code markers as well, and
        // enabling a peripheral regenerates every file, not only the new ones.
        const generateMode = readGenerateMode(before);
        if (generate && generateMode.mode === "Overwrite") {
            return errorResult(
                "This project's Code Generator output mode is Overwrite, where regenerating " +
                    "destroys code between the user-code markers too. Enabling a peripheral " +
                    "regenerates every file, not just the new ones. Switch the project to Merge " +
                    "first, or pass generate:false and regenerate deliberately.",
            );
        }

        const stamp = backupStamp();
        const projectBackups = backupProjectFile(projectPath, stamp).files;
        const sourceBackups = backupGeneratedSources(dirname(projectPath), stamp, (n) =>
            GENERATED_FILE_PATTERN.test(n),
        );
        if (Object.keys(sourceBackups.errors).length > 0) {
            return errorResult(
                "Refusing to proceed: some generated sources could not be backed up.\n" +
                    Object.entries(sourceBackups.errors)
                        .map(([f, e]) => `  ${f}: ${e}`)
                        .join("\n"),
            );
        }
        const backups = [...projectBackups, ...sourceBackups.files];
        const restoreHint = `\nBackups (strip the ".${stamp}.bak" suffix to restore):\n  ${backups.join("\n  ")}`;

        const scriptArgs: CodegenScriptArgs & {
            peripherals: string[];
            enable: boolean;
            registerFiles: boolean;
        } = {
            csRoot: resolveInstallation(config, args.installationVersion as string | undefined)
                .basePath,
            // Never in this session. Disabling needs the file edited between
            // setting the state and generating; and enabling-then-generating in
            // one session hangs indefinitely on the F families -- fifteen
            // minutes and still going for PORT on an F13, where the enable
            // alone takes seven seconds and a generate alone takes nine.
            // Generation runs as its own script below, either way.
            generate: false,
            expectMcu: expected.mcu,
            expectFamily: expected.family,
            peripherals,
            enable: args.enable !== false,
            registerFiles: args.registerFiles !== false,
        };

        try {
            const outcome = await runner.run<EnableResult>({
                projectPath,
                body: ENABLE_BODY,
                args: scriptArgs,
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok || !outcome.data) {
                return errorResult(
                    `The Code Generator bootstrap failed:\n${outcome.error ?? "(no traceback)"}${restoreHint}`,
                );
            }

            const data = outcome.data;
            const verdict = evaluateGate(
                expected,
                data.facts as Parameters<typeof evaluateGate>[1],
            );
            const disagreement = crossCheckGate(verdict, data.scriptSafeToGenerate === true);
            if (disagreement) return errorResult(`${disagreement}${restoreHint}`);

            if (!verdict.passed) {
                return errorResult(
                    "Refusing to touch the project: the code-generator engine is not correctly " +
                        "populated, and in that state it produces code built from the wrong " +
                        "register model without reporting any error.\n" +
                        verdict.checks
                            .filter((c) => !c.ok)
                            .map((c) => `  ${c.name}: expected ${c.expected}, got ${c.actual}`)
                            .join("\n") +
                        restoreHint,
                );
            }

            // DMAC never succeeds here and that is not a fault: it has no macro,
            // so the engine has nothing to switch. It is handled in the file
            // below, and counting it among the failures would turn a request for
            // DMAC alone into "no peripheral could be switched".
            const failed = data.peripherals.filter((p) => !p.ok && !isDmac(p.name));
            const attempted = data.peripherals.filter((p) => !isDmac(p.name));
            if (attempted.length > 0 && failed.length === attempted.length) {
                return errorResult(
                    `No peripheral could be switched: \n  ${failed
                        .map((p) => `${p.name}: ${p.error ?? "unknown failure"}`)
                        .join(
                            "\n  ",
                        )}\nThis device has: ${data.available.join(", ")}${restoreHint}`,
                );
            }

            // The engine cannot clear a function's usage flags -- see
            // clearModuleFunctionUsage. Do it in the file, then regenerate, so
            // r_systeminit.c stops calling something that is no longer emitted.
            let clearedFlags = 0;
            if (args.enable === false) {
                const current = readFileSync(projectPath, "utf-8");
                let patched = current;
                for (const name of peripherals) {
                    const step = clearModuleFunctionUsage(patched, name);
                    patched = step.text;
                    clearedFlags += step.cleared;
                }
                // The engine has no handle on DMAC either way round, so
                // switching it off is a file edit as well. Without this the call
                // would report success and leave the transfer configured.
                if (wantsDmac && hasDmac(patched)) {
                    const off = switchDmacOff(patched);
                    patched = off.text;
                    dmac = { switched: "off", vocabulary: null, registerWrites: 0 };
                }
                if (patched !== current) writeFileSync(projectPath, patched, "utf-8");

                if (generate) {
                    const regen = await runner.run<CodegenScriptResult>({
                        projectPath,
                        body: CODEGEN_BODY,
                        args: { ...scriptArgs, generate: true },
                        installationVersion: args.installationVersion as string | undefined,
                    });
                    if (!regen.ok) {
                        return errorResult(
                            `The peripherals were switched off but regeneration failed:\n${regen.error}${restoreHint}`,
                        );
                    }
                    data.generated = true;
                    data.generateError = regen.data?.generation?.error ?? null;
                }
            } else if (generate) {
                // Enabling generates in a second session for the same reason the
                // disable path above does: doing both in one hangs on the F
                // families. It has to carry the file registration too --
                // generation writes the driver to disk without adding it to the
                // project, and an unregistered .c is never compiled while the
                // build still reports success.
                const generateAndRegister = () =>
                    runner.run<{
                        generated: boolean;
                        generateError: string | null;
                        newFiles: string[];
                        registered: string[];
                        registerErrors: Record<string, string>;
                        alreadyInProject: string[];
                        saved: boolean;
                    }>({
                        projectPath,
                        body: GENERATE_AND_REGISTER_BODY,
                        args: { ...scriptArgs, generate: true },
                        installationVersion: args.installationVersion as string | undefined,
                    });

                /*
                 * DMAC's switch is spelled differently on different parts, and
                 * writing the wrong words is not refused -- the project saves,
                 * generates and compiles, and R_DMAC0_Create comes out empty. So
                 * each vocabulary is written, generated, and judged by whether
                 * that function writes registers, which is the only signal there
                 * is. Most families answer on the first attempt.
                 */
                const vocabularies =
                    wantsDmac && hasDmac(readFileSync(projectPath, "utf-8"))
                        ? DMAC_VOCABULARIES
                        : [null];

                let regen: Awaited<ReturnType<typeof generateAndRegister>> | null = null;
                for (const vocabulary of vocabularies) {
                    if (vocabulary) {
                        const current = readFileSync(projectPath, "utf-8");
                        const step = switchDmacOn(current, vocabulary);
                        writeFileSync(projectPath, step.text, "utf-8");
                    }

                    regen = await generateAndRegister();
                    if (!regen.ok || !regen.data) {
                        return errorResult(
                            `The peripherals were switched on but generation failed:\n${regen.error}${restoreHint}`,
                        );
                    }
                    if (!vocabulary) break;

                    const driver = join(dirname(projectPath), "r_cg_dmac.c");
                    const writes = existsSync(driver)
                        ? dmacCreateRegisterWrites(readFileSync(driver, "utf-8"))
                        : [];
                    if (writes.length > 0) {
                        dmac = {
                            switched: "on",
                            vocabulary: vocabulary.name,
                            registerWrites: writes.length,
                        };
                        break;
                    }
                    dmac = {
                        switched: "failed",
                        vocabulary: null,
                        registerWrites: 0,
                        triedVocabularies: DMAC_VOCABULARIES.map((v) => v.name),
                    };
                }
                if (!regen?.data) {
                    return errorResult(`Generation produced no result${restoreHint}`);
                }
                // None of them generated anything, so put the project back rather
                // than leaving it carrying words this part does not use.
                if (dmac?.switched === "failed") {
                    writeFileSync(
                        projectPath,
                        switchDmacOff(readFileSync(projectPath, "utf-8")).text,
                        "utf-8",
                    );
                }

                data.generated = regen.data.generated;
                data.generateError = regen.data.generateError;
                data.newFiles = regen.data.newFiles;
                data.registered = regen.data.registered;
                data.registerErrors = regen.data.registerErrors;
                data.alreadyInProject = regen.data.alreadyInProject;
                data.saved = regen.data.saved;
            }

            if (data.generateError) {
                return errorResult(
                    `The peripherals were switched but Generate() raised:\n${data.generateError}` +
                        `\nThe sources may be half-written.${restoreHint}`,
                );
            }

            const countsBefore = settingCounts(before);
            const countsAfter = settingCounts(readFileSync(projectPath, "utf-8"));
            const newSettings: Record<string, number> = {};
            for (const [key, count] of Object.entries(countsAfter)) {
                if (count !== (countsBefore[key] ?? 0)) newSettings[key] = count;
            }

            // Code Generator registers what it creates itself, so "we did not add
            // it" is not the same as "it is missing".
            const inProject = new Set([...data.registered, ...data.alreadyInProject]);
            const unregistered = data.newFiles.filter((f) => !inProject.has(f));

            return jsonResult({
                switched: args.enable !== false ? "on" : "off",
                peripherals: data.peripherals.map((p) => ({
                    name: p.name,
                    // The engine always fails on DMAC, so its verdict comes from
                    // the file route instead. Reporting the engine's "no macro"
                    // beside a DMAC that is switched on would read as a
                    // contradiction.
                    ok: isDmac(p.name) ? dmac?.switched === "on" : p.ok,
                    macro: p.macro,
                    functionCount: p.functions.length,
                    error: isDmac(p.name) && dmac?.switched === "on" ? null : p.error,
                })),
                projectSaved: data.saved,
                generated: data.generated,
                dmac: dmac
                    ? {
                          ...dmac,
                          why:
                              dmac.switched === "failed"
                                  ? "None of the known spellings of DMAC's switch produced a " +
                                    "driver on this part, so the project was put back as it " +
                                    "was. Read a GUI-configured project for this family and " +
                                    "compare its <DMA0> settings block."
                                  : dmac.switched === "on"
                                    ? `Switched in the project file -- DMAC has no macro for the ` +
                                      `engine to use. R_DMAC0_Create writes ` +
                                      `${dmac.registerWrites} registers. Only the switch was ` +
                                      `written: direction, size, addresses and trigger are still ` +
                                      `at the engine's defaults, and csplus_set_peripheral_config ` +
                                      `changes them.`
                                    : "Switched off in the project file.",
                      }
                    : undefined,
                newFiles: data.newFiles,
                inProject: [...inProject].sort(),
                notRegistered:
                    unregistered.length > 0
                        ? {
                              files: unregistered,
                              errors: data.registerErrors,
                              why:
                                  "These exist on disk but are not in the project, so they will " +
                                  "not be compiled. Add them with csplus_modify_project_files " +
                                  "(allowGeneratedFiles: true).",
                          }
                        : undefined,
                settingsNowAvailable: newSettings,
                backups,
                usageFlagsCleared: args.enable === false ? clearedFlags : undefined,
                durationMs: outcome.durationMs,
                note:
                    args.enable === false
                        ? "Switched off: the Create calls are gone from r_systeminit.c and the " +
                          "driver files are no longer in the project. Their r_cg_*.c files stay " +
                          "on disk as orphans -- Code Generator does not delete them -- and the " +
                          "settings are kept, so switching back on restores both."
                        : Object.keys(newSettings).length > 0
                          ? "Each newly enabled peripheral now has settings at their defaults. " +
                            "Change them with csplus_set_peripheral_config, then run " +
                            "csplus_generate_code again."
                          : undefined,
                warnings:
                    failed.length > 0 ? failed.map((p) => `${p.name}: ${p.error}`) : undefined,
            });
        } catch (err) {
            return errorResult(`${err instanceof Error ? err.message : String(err)}${restoreHint}`);
        }
    };
}
