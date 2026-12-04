import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    analyseOptionBytes,
    decodeOcdbg,
    decodeWatchdog,
    type OptionByteSet,
    parseMtpjOptionBytes,
    parseSrecOptionBytes,
} from "../../core/option-bytes.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_option_bytes",
    description:
        "Report the RL78 option bytes (0x000C0-0x000C3) a project will program, and check the " +
        "sources against each other: the link option UI fields, any -user_opt_byte / -ocdbg " +
        'typed into "Other additional options", and the bytes actually in the built .mot. ' +
        "Flags the on-chip debug control values that permanently lock the device, and whether " +
        "the debugger will be able to connect at all. Reads files directly -- no CS+, no target.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        buildMode: z
            .string()
            .optional()
            .describe("Build mode to report. Defaults to the project's current build mode."),
        imagePath: z
            .string()
            .optional()
            .describe("Read this .mot instead of locating one from the project and build mode."),
    },
    category: "analysis",
    annotations: {
        title: "CS+ Option Bytes",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

function findImage(projectPath: string, buildMode: string): string | null {
    const dir = join(dirname(projectPath), buildMode);
    if (!existsSync(dir)) return null;
    try {
        const images = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".mot"));
        return images.length > 0 ? join(dir, images[0]) : null;
    } catch {
        return null;
    }
}

function hex(value: number | null): string | null {
    return value === null ? null : `0x${value.toString(16).toUpperCase().padStart(2, "0")}`;
}

function asHexSet(set: OptionByteSet) {
    return { c0: hex(set.c0), c1: hex(set.c1), c2: hex(set.c2), c3: hex(set.c3) };
}

export function createHandler(_config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const projectPath = args.projectPath as string;

        let xml: string;
        try {
            xml = readFileSync(projectPath, "utf-8");
        } catch (err) {
            return errorResult(
                `Could not read ${projectPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }

        const project = parseMtpjOptionBytes(xml);
        if (project.modes.length === 0) {
            return errorResult(
                `${projectPath} has no build modes with link options. It may not be a CS+ for ` +
                    "CC project file.",
            );
        }

        const wanted = (args.buildMode as string | undefined) ?? project.currentBuildMode;
        const mode =
            project.modes.find((m) => m.buildMode === wanted) ??
            (wanted === null ? project.modes[0] : undefined);
        if (!mode) {
            return errorResult(
                `No build mode "${wanted}" in this project. Available: ` +
                    project.modes.map((m) => m.buildMode).join(", "),
            );
        }

        const imagePath =
            (args.imagePath as string | undefined) ?? findImage(projectPath, mode.buildMode);
        let image: OptionByteSet | null = null;
        if (imagePath && existsSync(imagePath)) {
            try {
                image = parseSrecOptionBytes(readFileSync(imagePath, "utf-8"));
            } catch (err) {
                return errorResult(
                    `Could not read ${imagePath}: ` +
                        (err instanceof Error ? err.message : String(err)),
                );
            }
        }

        const { findings, effective } = analyseOptionBytes({ mode, image, imagePath });

        // The image is the authoritative copy of what gets programmed, so decode
        // that when it exists and fall back to the project's intent when it does not.
        const decodeFrom = image ?? effective;

        return jsonResult({
            project: projectPath,
            buildMode: mode.buildMode,
            image: imagePath && image ? { path: imagePath, bytes: asHexSet(image) } : null,
            sources: {
                linkOptionUiField: {
                    userOptByteEnabled: mode.uiField.userOptByteEnabled,
                    ocdbgEnabled: mode.uiField.ocdbgEnabled,
                    ...asHexSet(mode.uiField),
                },
                otherAdditionalOptions: {
                    raw: mode.additionalOptions.raw,
                    ...asHexSet(mode.additionalOptions),
                },
            },
            effective: asHexSet(effective),
            onChipDebug: decodeFrom.c3 === null ? null : decodeOcdbg(decodeFrom.c3),
            watchdog: decodeFrom.c0 === null ? null : decodeWatchdog(decodeFrom.c0),
            // 0xC1 (LVD) and 0xC2 (flash mode and high-speed OCO frequency) are
            // reported raw on purpose. Their meaning is a per-device table in the
            // hardware manual, and a decode reconstructed from memory would be the
            // kind of confident, wrong answer this tool exists to catch.
            notDecoded: {
                c1: hex(decodeFrom.c1),
                c2: hex(decodeFrom.c2),
                note:
                    "0x000C1 is the LVD setting and 0x000C2 the flash operation mode plus the " +
                    "high-speed on-chip oscillator frequency (FRQSEL0-4 in bits 0-4). Both are " +
                    "per-device tables; look the values up in the device hardware manual.",
            },
            securityId: mode.securityId,
            findings,
            worstSeverity: findings.some((f) => f.severity === "error")
                ? "error"
                : findings.some((f) => f.severity === "warning")
                  ? "warning"
                  : "info",
        });
    };
}
