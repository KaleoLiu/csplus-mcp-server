import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { DEFAULT_DEVICE_FAMILY, RfpCli } from "../../core/rfp-cli.js";
import {
    errorResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_detect_tools",
    description:
        "Report which Renesas emulators the flash programmer can use (E1, E2, E2 Lite, E20) " +
        "and which device families and interfaces it supports. Run this before flashing to " +
        "learn the correct device-family and tool names.",
    inputSchema: {
        device: z
            .string()
            .optional()
            .default(DEFAULT_DEVICE_FAMILY)
            .describe(
                'Device family to query, e.g. "RL78". rfp-cli requires one even just to list ' +
                    "tools. Set listDevices to see every valid family.",
            ),
        tool: z
            .string()
            .optional()
            .describe('Emulator name, e.g. "e2l". Required only to list interfaces.'),
        listDevices: z
            .boolean()
            .optional()
            .default(false)
            .describe("Also list every supported device family."),
        listInterfaces: z
            .boolean()
            .optional()
            .default(false)
            .describe("Also list communication interfaces. Needs `tool` as well."),
    },
    category: "flash",
    annotations: {
        title: "CS+ Detect Emulators",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

/** rfp-cli echoes its banner on every call; drop it so sections stay readable. */
function stripBanner(text: string): string {
    return text
        .split(/\r?\n/)
        .filter(
            (l) =>
                !/^Renesas Flash Programmer CLI/i.test(l) &&
                !/^\s*(Module|Package) Version:/i.test(l),
        )
        .join("\n")
        .trim();
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const rfp = new RfpCli(config);

    return async (args) => {
        const device = (args.device as string | undefined) ?? DEFAULT_DEVICE_FAMILY;
        const tool = args.tool as string | undefined;

        try {
            const sections: string[] = [];

            const tools = await rfp.run(["-device", device, "-list-tools"]);
            sections.push(
                `--- Emulators usable with device family "${device}" ---\n` +
                    (stripBanner(tools.stdout || tools.stderr) || "(none reported)"),
            );

            if (args.listInterfaces) {
                if (!tool) {
                    sections.push(
                        "--- Interfaces ---\n(skipped: rfp-cli needs `tool` as well as `device`)",
                    );
                } else {
                    const ifaces = await rfp.run([
                        "-device",
                        device,
                        "-tool",
                        tool,
                        "-list-interfaces",
                    ]);
                    sections.push(
                        `--- Interfaces for ${tool} ---\n${stripBanner(ifaces.stdout || ifaces.stderr)}`,
                    );
                }
            }

            if (args.listDevices) {
                const devices = await rfp.run(["-list-devices"]);
                sections.push(
                    `--- Device families ---\n${stripBanner(devices.stdout || devices.stderr)}`,
                );
            }

            sections.push(
                "Note: the family is not the part number. An R5F100LE (RL78/G13) is " +
                    'programmed as device family "RL78".',
                `rfp-cli: ${rfp.exePath()}`,
            );

            return successResult(sections.join("\n\n"));
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
