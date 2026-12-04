import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    countSettings,
    flattenSettings,
    parseCodeGeneratorConfig,
    resolvePeripheral,
    settingsFor,
} from "../../core/peripheral-config.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_peripheral_settings",
    description:
        "Read the Code Generator peripheral configuration of a CS+ project: which peripherals " +
        "the device has, which are configured, and the settings of each. Parsed straight from " +
        "the .mtpj, so it needs neither CS+ nor the target. Read-only: use " +
        "csplus_set_peripheral_config to change a value, then csplus_generate_code to bring the " +
        "sources back into line with it.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        peripheral: z
            .string()
            .optional()
            .describe(
                'Report this peripheral in full, e.g. "WDT", "TAU0", "CGC", "PORT". ' +
                    "Omit for a summary of all of them.",
            ),
    },
    category: "codegen",
    annotations: {
        title: "CS+ Peripheral Settings",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

export function createHandler(_config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const projectPath = args.projectPath as string;
        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        let config: ReturnType<typeof parseCodeGeneratorConfig>;
        try {
            config = parseCodeGeneratorConfig(readFileSync(projectPath, "utf-8"));
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }

        const wanted = args.peripheral as string | undefined;

        if (wanted) {
            const { declaration, settingsKey, node } = resolvePeripheral(config, wanted);

            if (!node) {
                return jsonResult({
                    peripheral: wanted,
                    declared: declaration !== undefined,
                    configured: false,
                    declaration,
                    note: declaration
                        ? `"${wanted}" exists on this device but has never been configured, so ` +
                          "the project holds no settings for it. csplus_enable_peripheral " +
                          "writes the settings block, after which the values can be read and " +
                          "changed from here. Note that enabling alone leaves the generated " +
                          "Create function empty: what puts the peripheral to work is its " +
                          "in-use setting, and that one is named differently on every " +
                          "peripheral and every family."
                        : `No peripheral named "${wanted}". Call without the peripheral ` +
                          "argument to list what this device has.",
                });
            }

            return jsonResult({
                peripheral: wanted,
                // MACRO and SETTING sometimes use different names for the same
                // peripheral (TAU vs TAU0); report which key the values came from.
                settingsKey,
                declaration,
                settingCount: countSettings(node),
                settings: flattenSettings(node),
            });
        }

        const configured = config.declarations.filter((d) => d.configured).map((d) => d.name);
        const untouched = config.declarations.filter((d) => d.setFlag === "").map((d) => d.name);
        const disabled = config.declarations
            .filter((d) => d.setFlag.toLowerCase() === "false")
            .map((d) => d.name);

        return jsonResult({
            deviceFamily: config.deviceFamily,
            peripherals: config.declarations.map((d) => ({
                name: d.name,
                state: d.configured ? "configured" : d.setFlag === "" ? "untouched" : "disabled",
                helpId: d.helpId ?? null,
                settingCount: (() => {
                    const found = settingsFor(config, d);
                    return found ? countSettings(found.node) : 0;
                })(),
                channels: d.children.length > 0 ? d.children : undefined,
            })),
            summary: { configured, disabled, untouched },
            blockSizes: config.blockSizes,
            note:
                untouched.length > 0
                    ? `${untouched.length} peripheral(s) have never been configured, so the ` +
                      "project carries no settings for them at all. csplus_enable_peripheral " +
                      "writes the settings block for one; no GUI is involved. Enabling is not " +
                      "the same as using, though -- the generated Create function stays empty " +
                      "until the peripheral's in-use setting is set, and that setting is named " +
                      "differently on every peripheral and every family, so read the settings " +
                      "back rather than assuming a name."
                    : undefined,
        });
    };
}
