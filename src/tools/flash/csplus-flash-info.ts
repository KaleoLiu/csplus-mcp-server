import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    type ConnectionOptions,
    connectionArgs,
    connectionSchema,
    RfpCli,
    summariseRfp,
} from "../../core/rfp-cli.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_flash_info",
    description:
        "Connect to the target through an emulator and report what is actually there: device " +
        "part number, boot firmware version, flash memory map, and optionally the programmed " +
        "checksum and blank state. Nothing is erased or written. " +
        "It does interrupt the target: rfp-cli enters serial-programming mode, and by " +
        "default leaves the device reset after disconnecting, so a running program stops " +
        "until something releases it. Not for a product that must keep running. " +
        "Use this to confirm the board matches the project before flashing.",
    inputSchema: {
        ...connectionSchema,
        checksum: z
            .boolean()
            .optional()
            .default(false)
            .describe("Also read the device checksum. Slower, as it reads the whole flash."),
        blankCheck: z
            .boolean()
            .optional()
            .default(false)
            .describe("Also report whether the device is blank."),
        flashOptions: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Also read the device's flash options: the security flags and the access " +
                    "window. Worth checking before a programming run that has to succeed -- an " +
                    "access window narrower than the flash makes writes outside it fail, and " +
                    "security flags can forbid programming outright. These are NOT the RL78 " +
                    "user option bytes (watchdog, OCD); for those use csplus_option_bytes.",
            ),
    },
    category: "flash",
    annotations: {
        title: "CS+ Flash Info",
        // Not read-only: rfp-cli's documented default after disconnecting is -reset
        // ("-run: release the reset signal and run"), so the target is interrupted.
        // A client may auto-approve a read-only tool, and that is not what this is.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
    },
};

/** `    Device: R5F1XXXX` */
const DEVICE_LINE = /^\s*Device:\s*(\S+)/m;
/** `Connected to R5F1XXXX` */
const CONNECTED_LINE = /^Connected to\s+(\S+)/m;
/**
 * The device's boot firmware, from the Signature block. rfp-cli V1.03 prints it
 * as `Firmware Version: V3.03`; other
 * versions say `Boot Firmware Version:`. Anchored at line start so it never
 * takes `Tool Firmware Version:`, which is the emulator's.
 */
const BOOT_FW_LINE = /^\s*(?:Boot )?Firmware Version:\s*(\S+)/m;
/** `Tool: E2 emulator Lite (9XX000000X)` */
const TOOL_LINE = /^Tool:\s*(.+?)\s*\(([^)]+)\)/m;
/** `    00000000 - 0000FFFF: Code Flash 1 (Block Size: 1 KB)` */
const MEMORY_LINE = /^\s*([0-9A-Fa-f]{8})\s*-\s*([0-9A-Fa-f]{8}):\s*(.+?)\s*$/gm;

/** `  [Code Flash 1]       00000000 - 0000FFFF: Not Blank` */
const BLANK_LINE =
    /^\s*\[([^\]]+)\]\s+[0-9A-Fa-f]{8}\s*-\s*[0-9A-Fa-f]{8}:\s*(Not Blank|Blank)\s*$/gm;
/** Same shape, but the trailing field is a checksum rather than a blank verdict. */
const CHECKSUM_LINE =
    /^\s*\[([^\]]+)\]\s+[0-9A-Fa-f]{8}\s*-\s*[0-9A-Fa-f]{8}:\s*([0-9A-Fa-f]{4,8})\s*$/gm;

/** `Security Flags: none` */
const SECURITY_FLAGS_LINE = /^\s*Security Flags:\s*(.+?)\s*$/m;
/** `Access Window: 00000000,0000FFFF` */
const ACCESS_WINDOW_LINE = /^\s*Access Window:\s*([0-9A-Fa-f]{8}),([0-9A-Fa-f]{8})\s*$/m;

/**
 * Flash options as the device itself reports them (`-read-flashoptions`).
 *
 * Only two exist on RL78 -- `-list-flashoptions` offers exactly
 * `aw` and `flags`. In particular the user option bytes are *not* here: they live
 * in the image at 0xC0-0xC3 and come from the linker, which is why
 * csplus_option_bytes reads them from the .mot and the .mtpj instead.
 */
function readFlashOptions(
    out: string,
): { securityFlags: string; accessWindow: { start: string; end: string } | null } | null {
    const flags = SECURITY_FLAGS_LINE.exec(out);
    if (!flags) return null;
    const window = ACCESS_WINDOW_LINE.exec(out);
    return {
        securityFlags: flags[1],
        accessWindow: window
            ? { start: `0x${window[1].toUpperCase()}`, end: `0x${window[2].toUpperCase()}` }
            : null,
    };
}

/**
 * Pull the per-region blank and checksum verdicts out of the report.
 *
 * Both were being answered only inside `rawOutput`, which means a caller that
 * asked `blankCheck: true` got no field to look at and had to grep prose. The
 * two lines share a layout and differ only in their last field, so the blank
 * verdicts are matched first and their regions excluded from the checksums.
 */
function readRegionResults(out: string): {
    blank: Record<string, boolean>;
    checksum: Record<string, string>;
} {
    const blank: Record<string, boolean> = {};
    BLANK_LINE.lastIndex = 0;
    for (let m = BLANK_LINE.exec(out); m !== null; m = BLANK_LINE.exec(out)) {
        blank[m[1].trim()] = m[2] === "Blank";
    }

    const checksum: Record<string, string> = {};
    CHECKSUM_LINE.lastIndex = 0;
    for (let m = CHECKSUM_LINE.exec(out); m !== null; m = CHECKSUM_LINE.exec(out)) {
        checksum[m[1].trim()] = m[2];
    }
    return { blank, checksum };
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const rfp = new RfpCli(config);

    return async (args) => {
        const cliArgs = [...connectionArgs(args as unknown as ConnectionOptions), "-sig"];
        if (args.checksum) cliArgs.push("-checksum");
        if (args.blankCheck) cliArgs.push("-blankcheck");
        if (args.flashOptions) cliArgs.push("-read-flashoptions");

        try {
            const outcome = summariseRfp(await rfp.run(cliArgs));
            const out = outcome.output;

            const memory: Array<{ start: string; end: string; region: string; sizeBytes: number }> =
                [];
            for (const m of out.matchAll(MEMORY_LINE)) {
                const start = Number.parseInt(m[1], 16);
                const end = Number.parseInt(m[2], 16);
                memory.push({
                    start: `0x${m[1].toUpperCase()}`,
                    end: `0x${m[2].toUpperCase()}`,
                    region: m[3],
                    sizeBytes: end - start + 1,
                });
            }

            const toolMatch = TOOL_LINE.exec(out);
            const device = DEVICE_LINE.exec(out)?.[1] ?? CONNECTED_LINE.exec(out)?.[1] ?? null;

            if (!outcome.success) {
                return errorResult(
                    `Could not read the target.\nExit code: ${outcome.exitCode}\n` +
                        (outcome.errorLines.length > 0
                            ? `${outcome.errorLines.join("\n")}\n`
                            : "") +
                        `\n--- rfp-cli output ---\n${out || "(empty)"}`,
                );
            }

            return jsonResult({
                connected: true,
                device,
                bootFirmwareVersion: BOOT_FW_LINE.exec(out)?.[1] ?? null,
                emulator: toolMatch ? { model: toolMatch[1], serial: toolMatch[2] } : null,
                deviceFamilyUsed: args.device,
                interface: args.interface ?? "(tool default)",
                memory,
                ...(args.blankCheck ? { blank: readRegionResults(out).blank } : {}),
                ...(args.checksum ? { checksum: readRegionResults(out).checksum } : {}),
                ...(args.flashOptions ? { flashOptions: readFlashOptions(out) } : {}),
                rawOutput: out,
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
