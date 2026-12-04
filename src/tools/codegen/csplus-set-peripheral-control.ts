import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { parseCodeGeneratorConfig } from "../../core/peripheral-config.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { readExpectedDevice } from "../../scripts/codegen-script.js";
import {
    SET_CONTROLS_BODY,
    type SetControlsResult,
} from "../../scripts/peripheral-controls-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { resolveInstallation } from "../../utils/path-resolver.js";
import { backupProjectFile, backupStamp } from "../../utils/project-backup.js";

export const definition: ToolDefinition = {
    name: "csplus_set_peripheral_control",
    description:
        "Set a Code Generator setting through the control that holds it, choosing a list item " +
        "by its text. This reaches settings csplus_set_peripheral_config cannot: a channel's " +
        "mode on Serial or TAU, a DTC trigger source, an interrupt priority. Use it for any " +
        "setting whose stored value is a list position -- writing the number is accepted, " +
        "round-trips cleanly and selects a different item on a different part, because the " +
        "list differs by device. Read the permitted items with csplus_peripheral_controls " +
        "first. Writes the project file, so generate afterwards to bring the sources into line.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        peripheral: z
            .string()
            .describe('The module name as the engine knows it, e.g. "Serial", "TAU", "DTC".'),
        controls: z
            .array(
                z.object({
                    control: z
                        .string()
                        .describe('Control name, e.g. "cmbChannel", "imgCmbSource", "rdoUsed".'),
                    value: z
                        .string()
                        .describe(
                            'For a list, the item text exactly as offered ("UART0", "Timer RD ' +
                                'compare match A0"). For a check box or radio, "true" or "false".',
                        ),
                    macro: z
                        .string()
                        .optional()
                        .describe('Restrict to one macro, e.g. "SAU0" -- Serial has three.'),
                    index: z
                        .number()
                        .int()
                        .min(0)
                        .optional()
                        .describe(
                            "Which one, when a peripheral has several controls of the same " +
                                "name -- one cmbChannel per channel, one imgCmbSource per DTC " +
                                "block. Default 0, the first.",
                        ),
                }),
            )
            .min(1)
            .describe("The controls to set, applied in order and saved together."),
        backup: z
            .boolean()
            .optional()
            .describe("Copy the project files aside first. Default true."),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "codegen",
    annotations: {
        title: "CS+ Set Peripheral Control",
        readOnlyHint: false,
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

        const installationVersion = args.installationVersion as string | undefined;
        let expected: { mcu: string; family: string };
        try {
            const projectText = readFileSync(projectPath, "utf-8");
            expected = readExpectedDevice(
                projectText,
                parseCodeGeneratorConfig(projectText).deviceFamily,
            );
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }

        const backups =
            args.backup === false ? [] : backupProjectFile(projectPath, backupStamp()).files;

        const runner = new ScriptRunner(config);
        const outcome = await runner.run<SetControlsResult>({
            projectPath,
            body: SET_CONTROLS_BODY,
            args: {
                csRoot: resolveInstallation(config, installationVersion).basePath,
                generate: false,
                expectMcu: expected.mcu,
                expectFamily: expected.family,
                peripheral: args.peripheral as string,
                controls: args.controls,
            },
            installationVersion,
            timeoutMs: config.timeouts.scriptMs,
        });

        if (!outcome.ok || !outcome.data) {
            return errorResult(`Setting the peripheral control failed: ${outcome.error}`);
        }
        const data = outcome.data;
        if (!data.safe) {
            return errorResult(
                "The code generator safety gate refused, so nothing was written. The project's " +
                    `device did not match what was expected (${expected.mcu} / ${expected.family}).`,
            );
        }
        if (data.error) {
            return errorResult(`The code generator refused the change: ${data.error}`);
        }

        const rejected = data.rejected ?? [];
        const applied = data.applied ?? [];

        if (applied.length === 0) {
            return errorResult(
                `Nothing was applied. ${rejected
                    .map(
                        (r) =>
                            `${r.control}: ${r.reason}` +
                            (r.offered ? ` (offered: ${r.offered.join(", ")})` : ""),
                    )
                    .join("; ")}`,
            );
        }

        return jsonResult({
            project: projectPath,
            peripheral: args.peripheral,
            applied,
            // Not a footnote: without clearing the other end of a radio pair,
            // SaveSetting throws a duplicate key, because WinForms only enforces
            // mutual exclusion once a control has a window handle.
            clearedSiblings: data.cleared ?? [],
            rejected,
            saved: data.saved,
            backups,
            note: data.saved
                ? "The project file is written; the generated sources still reflect the old " +
                  "values until csplus_generate_code runs. Check the result by reading the " +
                  "generated R_*_Create, not the file list."
                : "The controls were set but the project was not saved, so nothing persisted.",
        });
    };
}
