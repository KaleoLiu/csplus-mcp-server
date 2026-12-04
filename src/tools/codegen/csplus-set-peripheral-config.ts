import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { parseCodeGeneratorConfig } from "../../core/peripheral-config.js";
import {
    indexPeripheralFlags,
    indexSettings,
    PeripheralWriteError,
    setSettings,
    settingPath,
} from "../../core/peripheral-write.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { readExpectedDevice } from "../../scripts/codegen-script.js";
import { NORMALISE_BODY } from "../../scripts/peripheral-enable-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { resolveInstallation } from "../../utils/path-resolver.js";
import { backupProjectFile, backupStamp } from "../../utils/project-backup.js";

export const definition: ToolDefinition = {
    name: "csplus_set_peripheral_config",
    description:
        "Change Code Generator peripheral settings in a CS+ project, addressed by dotted path " +
        '(e.g. "PORT.PortP6.P63.Output_value"). Edits only the exact attribute values named, ' +
        "leaving the rest of the project file byte-identical, and backs it up first. This " +
        "changes the configuration only -- the generated sources still reflect the old values " +
        "until csplus_generate_code is run, so the two disagree in between. Read the current " +
        "values with csplus_peripheral_settings first. A peripheral that has never been " +
        "configured has no settings at all -- switch it on with csplus_enable_peripheral, " +
        "which creates them at their defaults. Values the code generator cannot represent are " +
        "silently replaced by ones it can, so by default the write is checked against the " +
        "engine afterwards and any value it did not take is reported.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        settings: z
            .record(z.string(), z.string())
            .describe(
                'Settings to write, keyed by dotted path: {"PORT.PortP6.P63.Output_value": "1"}. ' +
                    "Values are the same plain tokens CS+ stores, e.g. used / unused / output.",
            ),
        verify: z
            .boolean()
            .optional()
            .describe(
                "Ask the code generator which of the written values it actually accepts, and " +
                    "report any it replaced. Costs one CS+ start, about 15 seconds. Default " +
                    "true -- an unaccepted value is otherwise invisible until the silicon " +
                    "misbehaves.",
            ),
        dryRun: z
            .boolean()
            .optional()
            .describe("Report what would change without writing. Default false."),
        backup: z
            .boolean()
            .optional()
            .describe("Copy the project files aside first. Default true."),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "codegen",
    annotations: {
        title: "CS+ Set Peripheral Config",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

/**
 * Map a settings key to the module the engine knows it by.
 *
 * The MACRO block declares each peripheral with its children, and the SETTING
 * block files values under whichever child was configured:
 *
 *     <Serial ...><SAU0/><SAU1/><IICA0/></Serial>    settings land under IICA0
 *     <TAU ...><TAU0/></TAU>                          settings land under TAU0
 *
 * Returns the key unchanged when it is already a module name, or when the
 * project declares nothing matching -- the caller then asks the engine about a
 * name it will not find, which is no worse than not asking.
 */
function moduleForSettingsKey(projectText: string, key: string): string {
    try {
        const { declarations } = parseCodeGeneratorConfig(projectText);
        if (declarations.some((d) => d.name === key)) return key;
        const owner = declarations.find((d) => d.children.includes(key));
        return owner ? owner.name : key;
    } catch {
        return key;
    }
}

interface EngineCheck {
    accepted: string[];
    rejected: { path: string; wanted: string; actual: string }[];
    /** Set when the check could not be run; the values are then unconfirmed. */
    error?: string;
}

/**
 * Round-trip the file through the code generator and see what survives.
 *
 * `GetSetting` loads the stored values into the peripheral's controls, which is
 * exactly where a value the hardware cannot express gets dropped; `SaveSetting`
 * writes the controls back. So reading the file afterwards answers "which of my
 * values did the engine take?" for any device and any peripheral, with no schema
 * to keep up to date.
 *
 * Measured on RL78/G13: writing `ADC.Resolution = "12bit"` leaves the file saying
 * 12bit, the generated code initialising the converter to 10-bit, and the build
 * succeeding. After the round-trip the file says 10bit and the disagreement is
 * visible.
 */
async function verifyWithEngine(
    runner: ScriptRunner,
    config: CsPlusConfig,
    projectPath: string,
    projectText: string,
    expected: { mcu: string; family: string },
    changes: { path: string; to: string }[],
    installationVersion: string | undefined,
): Promise<EngineCheck> {
    // Only the peripherals actually touched need normalising -- but the first
    // segment of a setting path is the SETTINGS key, not the module name. The
    // engine indexes modules by the MACRO name, so "IICA0.Mode" has to be looked
    // up as "Serial" and "TAU0.Channel0..." as "TAU". Passing the settings key
    // straight through found no module, skipped the round-trip, and reported
    // every value as accepted -- a verification that verified nothing.
    const peripherals = [...new Set(changes.map((c) => c.path.split(".")[0]))].map((key) =>
        moduleForSettingsKey(projectText, key),
    );

    try {
        const outcome = await runner.run<{
            normalised: string[];
            failed: Record<string, string>;
            unknown: string[];
        }>({
            projectPath,
            body: NORMALISE_BODY,
            args: {
                csRoot: resolveInstallation(config, installationVersion).basePath,
                generate: false,
                expectMcu: expected.mcu,
                expectFamily: expected.family,
                peripherals,
            },
            installationVersion,
        });
        if (!outcome.ok) {
            return { accepted: [], rejected: [], error: outcome.error ?? "(no traceback)" };
        }
        // A name the engine does not know means the round-trip never touched
        // those settings, so "accepted" below would be an empty claim.
        const unknown = outcome.data?.unknown ?? [];
        if (unknown.length > 0) {
            return {
                accepted: [],
                rejected: [],
                error:
                    `The code generator has no module called ${unknown.join(", ")}, so the ` +
                    "written values could not be checked against it. They are on disk but " +
                    "unconfirmed.",
            };
        }
    } catch (err) {
        return {
            accepted: [],
            rejected: [],
            error: err instanceof Error ? err.message : String(err),
        };
    }

    const after = new Map(
        indexSettings(readFileSync(projectPath, "utf-8")).map((s) => [settingPath(s), s.value]),
    );
    const accepted: string[] = [];
    const rejected: EngineCheck["rejected"] = [];
    for (const change of changes) {
        const actual = after.get(change.path) ?? "(gone)";
        if (actual === change.to) accepted.push(change.path);
        else rejected.push({ path: change.path, wanted: change.to, actual });
    }
    return { accepted, rejected };
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        const settings = args.settings as Record<string, string> | undefined;
        const dryRun = args.dryRun === true;

        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }
        if (!settings || Object.keys(settings).length === 0) {
            return errorResult('Nothing to do: "settings" is empty.');
        }

        let projectText: string;
        try {
            projectText = readFileSync(projectPath, "utf-8");
        } catch (err) {
            return errorResult(
                `Could not read the project file: ${err instanceof Error ? err.message : err}`,
            );
        }

        let result: ReturnType<typeof setSettings>;
        try {
            result = setSettings(projectText, settings);
        } catch (err) {
            if (err instanceof PeripheralWriteError) return errorResult(err.message);
            throw err;
        }

        // A peripheral whose SetFlag is not True is ignored by the generator even
        // though its settings are stored, so a write there would look like it took
        // effect and then change nothing. Say so rather than let it confuse later.
        const flags = new Map(indexPeripheralFlags(projectText).map((f) => [f.name, f.setFlag]));
        const declarations = parseCodeGeneratorConfig(projectText).declarations;
        const inertWarnings: string[] = [];
        for (const change of [...result.changes, ...result.unchanged]) {
            const top = change.path.split(".")[0];
            // SETTING files values under the unit (TAU0) while MACRO declares the
            // family (TAU), so fall back to whichever declaration owns the child.
            const owner =
                (flags.has(top) ? top : undefined) ??
                declarations.find((d) => d.children.includes(top))?.name;
            const flag = owner ? flags.get(owner) : undefined;
            if (flag !== undefined && flag.toLowerCase() !== "true") {
                inertWarnings.push(
                    `${change.path}: peripheral ${owner} has SetFlag="${flag}", so Code Generator ` +
                        "will not emit anything for it and this value will have no effect.",
                );
            }
        }

        if (result.changes.length === 0) {
            return jsonResult({
                written: false,
                changed: [],
                alreadyCorrect: result.unchanged,
                warnings: inertWarnings,
                note: "Every requested value was already set; the project file was not touched.",
            });
        }

        if (dryRun) {
            return jsonResult({
                written: false,
                wouldChange: result.changes,
                alreadyCorrect: result.unchanged,
                warnings: inertWarnings,
                note: "Dry run: the project file was not modified.",
            });
        }

        const backups =
            args.backup === false ? [] : backupProjectFile(projectPath, backupStamp()).files;

        try {
            writeFileSync(projectPath, result.text, "utf-8");
        } catch (err) {
            return errorResult(
                `Could not write the project file: ${err instanceof Error ? err.message : err}` +
                    (backups.length > 0 ? `\nBackups: ${backups.join(", ")}` : ""),
            );
        }

        // Re-index from what is now on disk: proof the edit landed where intended
        // and that the file is still parseable, rather than trusting the splice.
        const verified: string[] = [];
        const wrong: string[] = [];
        try {
            const after = new Map(
                indexSettings(readFileSync(projectPath, "utf-8")).map((s) => [
                    settingPath(s),
                    s.value,
                ]),
            );
            for (const change of result.changes) {
                if (after.get(change.path) === change.to) verified.push(change.path);
                else wrong.push(`${change.path} reads "${after.get(change.path)}"`);
            }
        } catch (err) {
            return errorResult(
                "The project file was written but can no longer be parsed: " +
                    `${err instanceof Error ? err.message : err}\n` +
                    `Restore from the backup: ${backups.join(", ")}`,
            );
        }

        if (wrong.length > 0) {
            return errorResult(
                `The project file was written but does not read back as expected:\n  ${wrong.join("\n  ")}\n` +
                    `Restore from the backup: ${backups.join(", ")}`,
            );
        }

        // Everything above proves the bytes landed. It does not prove the code
        // generator will honour them: a value the peripheral's controls cannot
        // represent is dropped without a word, leaving the project file and the
        // generated sources describing different hardware.
        let engineCheck: EngineCheck | undefined;
        if (args.verify !== false) {
            engineCheck = await verifyWithEngine(
                runner,
                config,
                projectPath,
                projectText,
                readExpectedDevice(projectText, parseCodeGeneratorConfig(projectText).deviceFamily),
                result.changes,
                args.installationVersion as string | undefined,
            );
            if (engineCheck.error) {
                return errorResult(
                    "The project file was written, but the values could not be checked against " +
                        `the code generator:\n  ${engineCheck.error}` +
                        (backups.length > 0 ? `\nBackups: ${backups.join(", ")}` : ""),
                );
            }
            if (engineCheck.rejected.length > 0) {
                return errorResult(
                    "The project file was written, but the code generator did not accept every " +
                        "value. It replaces an impossible value with a possible one and reports " +
                        "nothing, so these settings do NOT describe what the generated code will " +
                        "do:\n" +
                        engineCheck.rejected
                            .map(
                                (r) =>
                                    `  ${r.path}: asked for "${r.wanted}", engine kept "${r.actual}"`,
                            )
                            .join("\n") +
                        `\n\nThe file now records the engine's values, not yours. Accepted: ` +
                        `${engineCheck.accepted.length}/${result.changes.length}.` +
                        (backups.length > 0 ? `\nBackups: ${backups.join(", ")}` : ""),
                );
            }
        }

        return jsonResult({
            written: true,
            changed: result.changes,
            engineAccepted: engineCheck ? engineCheck.accepted : undefined,
            engineChecked: args.verify !== false,
            alreadyCorrect: result.unchanged,
            verified,
            backups,
            warnings: inertWarnings,
            note:
                "The generated sources still reflect the previous values. Run csplus_generate_code " +
                "to bring them into line.",
        });
    };
}
