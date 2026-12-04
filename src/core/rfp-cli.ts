import { existsSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../config/types.js";
import { logger } from "../utils/logger.js";
import { type ProcessResult, ProcessRunner } from "../utils/process-runner.js";
import { getDaemon } from "./daemon.js";

/**
 * Wrapper around Renesas Flash Programmer's CLI (rfp-cli.exe).
 *
 * Independent of CS+: it talks to the emulator directly, so flashing works even
 * when the IDE is busy or absent. Unlike CS+, rfp-cli does return meaningful exit
 * codes, and its output is parsed only for detail.
 */
export class RfpCliNotFoundError extends Error {}

/** This server's own debug session is holding the emulator rfp-cli needs. */
export class EmulatorBusyError extends Error {}

/** Arguments that only enumerate tools/devices/interfaces and never touch a target. */
const LISTING_ONLY = new Set(["-list-tools", "-list-devices", "-list-interfaces"]);

/**
 * One emulator, so one rfp-cli at a time. The MCP SDK runs tool calls
 * concurrently; two flash operations issued in one turn would otherwise both try
 * to claim the same E2 Lite. Module-level because every tool builds its own
 * RfpCli, and the emulator is shared by all of them.
 */
let rfpQueue: Promise<unknown> = Promise.resolve();

/**
 * Default device family for this server's scope. rfp-cli groups parts by family,
 * and every RL78 without its own entry (G13 included) is programmed as "RL78".
 */
export const DEFAULT_DEVICE_FAMILY = "RL78";

/** Connection settings shared by every flash operation. */
export const connectionSchema = {
    device: z
        .string()
        .default(DEFAULT_DEVICE_FAMILY)
        .describe(
            'Device FAMILY as rfp-cli names it -- "RL78", "RL78/G16", "RX100", ... NOT the part ' +
                'number: an R5F100LE (RL78/G13) is programmed as "RL78". ' +
                "csplus_detect_tools lists the valid values.",
        ),
    tool: z
        .string()
        .describe(
            'Emulator to use. For RL78: "e1", "e2", "e2l" (E2 Lite) or "e20". ' +
                "Run csplus_detect_tools to see what is attached.",
        ),
    toolSerial: z
        .string()
        .optional()
        .describe("Serial number, when more than one emulator of the same type is attached."),
    interface: z
        .string()
        .optional()
        .describe(
            'Communication interface as rfp-cli names it. RL78 with E1/E2/E2 Lite uses "uart1" ' +
                "(1 wire UART). csplus_detect_tools with listInterfaces reports the valid values.",
        ),
    speed: z
        .string()
        .optional()
        .describe(
            'Communication speed in bps, e.g. "1000000". Omit to let rfp-cli negotiate the ' +
                "fastest the target supports.",
        ),
    voltage: z
        .number()
        .optional()
        .describe(
            "Supply power from the emulator at this voltage, e.g. 3.3. Omit to not supply power.",
        ),
    wideVoltage: z.boolean().optional().describe("Use RL78 wide-voltage mode."),
    oscillator: z.string().optional().describe("Main clock frequency, when the device needs it."),
};

export interface ConnectionOptions {
    device: string;
    tool: string;
    toolSerial?: string;
    interface?: string;
    speed?: string;
    voltage?: number;
    wideVoltage?: boolean;
    oscillator?: string;
}

/** Translate connection options into rfp-cli switches. */
export function connectionArgs(options: ConnectionOptions): string[] {
    const args: string[] = [
        "-device",
        options.device,
        "-tool",
        options.toolSerial ? `${options.tool}:${options.toolSerial}` : options.tool,
    ];
    if (options.interface) args.push("-interface", options.interface);
    if (options.speed) args.push("-speed", options.speed);
    if (options.voltage !== undefined) args.push("-voltage", String(options.voltage));
    if (options.wideVoltage) args.push("-widevoltage");
    if (options.oscillator) args.push("-osc", options.oscillator);
    return args;
}

export class RfpCli {
    private config: CsPlusConfig;
    private processRunner = new ProcessRunner();

    constructor(config: CsPlusConfig) {
        this.config = config;
    }

    exePath(): string {
        const exe = this.config.toolchainPaths.rfpCli;
        if (!exe || !existsSync(exe)) {
            throw new RfpCliNotFoundError(
                "rfp-cli.exe not found. Install Renesas Flash Programmer, or set " +
                    "toolchainPaths.rfpCli in csplus-mcp-server.config.json.",
            );
        }
        return exe;
    }

    /**
     * `-noquery` is always passed: without it rfp-cli can block on a console prompt
     * with nobody to answer it. `-noprogress` keeps progress bars out of the output.
     */
    async run(args: string[], timeoutMs?: number): Promise<ProcessResult> {
        const exe = this.exePath();
        if (!args.some((a) => LISTING_ONLY.has(a))) this.assertEmulatorFree();
        const full = ["-noquery", "-noprogress", ...args];
        logger.debug("rfp-cli", { exe, args: full });
        const go = () =>
            this.processRunner.run(exe, full, {
                timeoutMs: timeoutMs ?? this.config.timeouts.rfpMs,
                codepage: this.config.consoleCodepage,
            });
        const result = rfpQueue.then(go, go);
        rfpQueue = result.catch(() => undefined);
        return result;
    }

    /**
     * Refuse to touch the target while this server's own CS+ is up.
     *
     * Nothing used to check: a model could open a debug session and then, in the
     * same conversation, call csplus_flash_program -- sending rfp-cli to put a chip
     * that CS+ holds under on-chip debug into serial-programming mode. A chip left
     * in OCD state fails with E3000105 until the board is power-cycled, and the
     * emulator side of that family is what CLAUDE.md 0 treats as unrecoverable.
     *
     * Keyed on CS+ being alive, not on a session being open, on purpose: CS+ can
     * hold the debug tool with no session recorded (a start that connected and then
     * failed to download), and refusing costs one csplus_debug_stop while guessing
     * wrong costs the emulator.
     */
    private assertEmulatorFree(): void {
        if (getDaemon(this.config).status().running) {
            throw new EmulatorBusyError(
                "A CS+ debug daemon started by this server is running and may be holding the " +
                    "emulator. Call csplus_debug_stop first (without keepCsPlusRunning), then " +
                    "retry. rfp-cli and a debug session cannot share one E2 Lite.",
            );
        }
    }
}

export interface RfpOutcome {
    success: boolean;
    exitCode: number | null;
    output: string;
    /** Lines that look like errors, for a short summary. */
    errorLines: string[];
}

/**
 * rfp-cli's real error format is a bracketed prefix -- `[Error] E3000204: An
 * error occurred while communicating with the tool.` -- which the original
 * pattern (anchored on a bare `Error:`) never matched. Every genuine rfp-cli
 * failure therefore summarised as zero error lines, and the tool's report
 * showed no "Errors:" section at all; the reason was only visible to someone
 * reading the raw output dump underneath. Found by the first test written
 * against this function, 2026-08-11.
 */
const ERROR_LINE = /^\[?error\]?[:\s]|error\(\w+\)|failed/i;

export function summariseRfp(result: ProcessResult): RfpOutcome {
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    const errorLines = output
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l !== "" && ERROR_LINE.test(l));

    return {
        success: result.exitCode === 0 && !result.timedOut,
        exitCode: result.exitCode,
        output,
        errorLines,
    };
}
