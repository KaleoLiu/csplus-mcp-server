import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { parseCodeGeneratorConfig } from "../../core/peripheral-config.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { readExpectedDevice } from "../../scripts/codegen-script.js";
import {
    READ_CONTROLS_BODY,
    type ReadControlsResult,
} from "../../scripts/peripheral-controls-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { resolveInstallation } from "../../utils/path-resolver.js";

export const definition: ToolDefinition = {
    name: "csplus_peripheral_controls",
    description:
        "List the settings a peripheral really offers, read out of the running code generator " +
        "rather than the project file: every control, and for each list the exact items it " +
        "will accept. Use this before csplus_set_peripheral_control, and whenever a value has " +
        "been refused -- the permitted values are these items, so they can be read instead of " +
        "guessed. It also reaches settings csplus_peripheral_settings cannot show: channel " +
        "modes, trigger sources and interrupt priorities live on controls with no plain entry " +
        "in the project file. Needs CS+ and takes about 15 seconds; read-only.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        peripherals: z
            .array(z.string())
            .optional()
            .describe(
                'Which peripherals to report, e.g. ["Serial", "TAU"]. Omit for every ' +
                    "peripheral the device has, which is slower but complete.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "codegen",
    annotations: {
        title: "CS+ Peripheral Controls",
        readOnlyHint: true,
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

        const runner = new ScriptRunner(config);
        const outcome = await runner.run<ReadControlsResult>({
            projectPath,
            body: READ_CONTROLS_BODY,
            args: {
                csRoot: resolveInstallation(config, installationVersion).basePath,
                generate: false,
                expectMcu: expected.mcu,
                expectFamily: expected.family,
                peripherals: (args.peripherals as string[] | undefined) ?? null,
            },
            installationVersion,
            timeoutMs: config.timeouts.scriptMs,
        });

        if (!outcome.ok || !outcome.data) {
            return errorResult(`Reading the peripheral controls failed: ${outcome.error}`);
        }
        // A refused gate returns an empty result that reads exactly like "this
        // peripheral has no settings". Saying so is the difference between a
        // measurement and a silence.
        if (!outcome.data.safe) {
            return errorResult(
                "The code generator safety gate refused, so nothing was read. The project's " +
                    `device did not match what was expected (${expected.mcu} / ${expected.family}). ` +
                    "No conclusion can be drawn about this peripheral's settings.",
            );
        }

        const peripherals = outcome.data.peripherals.map((p) => ({
            ...p,
            controlCount: p.controls.length,
        }));

        return jsonResult({
            project: projectPath,
            device: expected.mcu,
            available: outcome.data.available,
            peripherals,
            note:
                "Items are what the engine will accept for that control. Set one with " +
                "csplus_set_peripheral_control, by the item's text -- a stored setting for a " +
                "list is a position in it, and the same number means a different item on a " +
                "different part, silently.",
        });
    };
}
