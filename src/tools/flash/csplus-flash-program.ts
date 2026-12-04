import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { decodeOcdbg, parseSrecOptionBytes } from "../../core/option-bytes.js";
import {
    type ConnectionOptions,
    connectionArgs,
    connectionSchema,
    RfpCli,
    summariseRfp,
} from "../../core/rfp-cli.js";
import {
    errorResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

/** `Connected to R5F1XXXX` -- the only part number rfp-cli ever reports. */
const CONNECTED_LINE = /^Connected to\s+(\S+)/m;

export const definition: ToolDefinition = {
    name: "csplus_flash_program",
    description:
        "Erase, program and verify a hex/mot/bin image onto a Renesas device through an " +
        "attached emulator, using Renesas Flash Programmer. Independent of CS+, so it works " +
        "while the IDE is closed. Defaults to erase + program + verify.",
    inputSchema: {
        ...connectionSchema,
        file: z
            .string()
            .describe(
                "Image to program (.mot / .hex / .abs output). Usually <buildMode>/<project>.mot.",
            ),
        skipErase: z
            .boolean()
            .optional()
            .default(false)
            .describe("Do not erase before programming."),
        skipVerify: z
            .boolean()
            .optional()
            .default(false)
            .describe("Do not verify after programming."),
        runAfter: z
            .boolean()
            .optional()
            .default(false)
            .describe("Release reset and let the target run after disconnecting."),
        allowPermanentLockRisk: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Program an image whose on-chip-debug option byte (0x000C3) enables debugging " +
                    "WITHOUT erasing flash on a security-ID mismatch -- the 0x84 pattern. A later " +
                    "ID mismatch then locks the chip permanently. Refused unless this is true; use " +
                    "-ocdbg=85 instead unless you specifically need this.",
            ),
    },
    category: "flash",
    annotations: {
        title: "CS+ Flash Program",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const rfp = new RfpCli(config);

    return async (args) => {
        const file = args.file as string;
        if (!existsSync(file)) {
            return errorResult(`Image not found: ${file}. Build the project first.`);
        }

        /*
         * Check the OCD option byte before it reaches silicon. The decoder already
         * existed -- csplus_option_bytes uses it -- but the one tool that commits an
         * image to the chip never asked, so a build carrying -ocdbg=84 programmed
         * and verified as "SUCCEEDED". CLAUDE.md 0 lists that value among the
         * actions that cannot be undone. Only S-records can be read here; for other
         * formats the report says the check did not happen rather than implying it
         * passed.
         */
        let optionByteNote = "";
        if (/\.(mot|srec|s19|s28|s37)$/i.test(file)) {
            const c3 = parseSrecOptionBytes(readFileSync(file, "utf-8")).c3;
            if (c3 !== null) {
                const ocd = decodeOcdbg(c3);
                if (ocd.permanentLockRisk && args.allowPermanentLockRisk !== true) {
                    return errorResult(
                        `Refused: ${file} sets the on-chip-debug option byte (0x000C3) to ` +
                            `0x${c3.toString(16).toUpperCase().padStart(2, "0")}. ${ocd.summary}\n\n` +
                            "Nothing was programmed. Rebuild with -ocdbg=85, or pass " +
                            "allowPermanentLockRisk: true if this value is intended.",
                    );
                }
                optionByteNote = `Option byte 0x000C3 = 0x${c3.toString(16).toUpperCase().padStart(2, "0")}: ${ocd.summary}`;
            } else {
                optionByteNote =
                    "Option byte 0x000C3 is not in this image, so the device keeps whatever it has.";
            }
        } else {
            optionByteNote =
                "Option bytes NOT checked: only S-record images (.mot) can be read here. Run " +
                "csplus_option_bytes on the project if the on-chip-debug setting matters.";
        }

        const skipErase = (args.skipErase as boolean | undefined) ?? false;
        const skipVerify = (args.skipVerify as boolean | undefined) ?? false;

        const cliArgs = [...connectionArgs(args as unknown as ConnectionOptions)];
        if (!skipErase) cliArgs.push("-erase");
        cliArgs.push("-program");
        if (!skipVerify) cliArgs.push("-verify");
        if (args.runAfter) cliArgs.push("-run");
        cliArgs.push(file);

        try {
            const outcome = summariseRfp(await rfp.run(cliArgs));
            const steps = [
                skipErase ? null : "erase",
                "program",
                skipVerify ? null : "verify",
            ].filter(Boolean);

            // rfp-cli validates the device FAMILY and nothing finer. Measured
            // 2026-08-05: an image built for an R5F100LE programmed cleanly onto
            // a different 64 KB RL78 part -- both "RL78", so nothing objected and
            // the device checksum simply changed. Reporting the part number the
            // emulator actually found is the only cross-check available here.
            const connectedTo = CONNECTED_LINE.exec(outcome.output)?.[1] ?? null;

            const report = [
                `Flash ${outcome.success ? "SUCCEEDED" : "FAILED"} (${steps.join(" + ")})`,
                `Image: ${file}`,
                `Device: ${args.device}   Tool: ${args.tool}`,
                connectedTo
                    ? `Programmed onto: ${connectedTo}  -- rfp-cli checks only the family ` +
                      `"${args.device}", never that the image was built for this exact part. ` +
                      "Confirm this is the part the image targets."
                    : "",
                optionByteNote,
                `Exit code: ${outcome.exitCode}`,
                outcome.errorLines.length > 0 ? `\nErrors:\n${outcome.errorLines.join("\n")}` : "",
                `\n--- rfp-cli output ---\n${outcome.output || "(empty)"}`,
            ]
                .filter((s) => s !== "")
                .join("\n");

            return outcome.success ? successResult(report) : errorResult(report);
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
