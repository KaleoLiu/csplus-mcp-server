import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as flashInfo from "../../../src/tools/flash/csplus-flash-info.js";
import { type RfpStub, stubRfp, textOf } from "../../helpers/rfp-stub.js";

/**
 * The read-only one, and the only tool that can tell a wedged emulator from a
 * healthy one: csplus_detect_tools still reports the serial when the E2 Lite is
 * stuck in session state, because that read never reaches the firmware
 * handshake. flash_info actually connects, so it is the one that returns
 * E3000204 -- which makes its failure path worth pinning down.
 *
 * The sample output below is a real capture over an E2 Lite, with the part number replaced.
 */

const REAL_OUTPUT = [
    "Renesas Flash Programmer CLI V1.16",
    " Module Version: V3.23.00.000",
    "",
    "Connecting the tool (E2 emulator Lite)",
    "Tool: E2 emulator Lite (9XX000000X)",
    "Interface: 1 wire UART",
    "Tool Firmware Version: V3.05.00.000",
    "",
    "Emulator power supply: OFF",
    "Connecting the target device",
    "Speed: 1,000,000 bps",
    "Connected to R5F1XXXX",
    "",
    "Signature:",
    "    Device: R5F1XXXX",
    "    Boot Firmware Version: V3.03",
    "    Device Code: 10 00 06",
    "",
    "Memory Info:",
    "    00000000 - 0000FFFF: Code Flash 1 (Block Size: 1 KB)",
    "    000F1000 - 000F1FFF: Data Flash 1 (Block Size: 1 KB)",
    "",
    "Disconnecting the tool",
    "",
    "Operation successful",
].join("\r\n");

const handler = flashInfo.createHandler(loadConfig());
let rfp: RfpStub | null = null;

afterEach(() => {
    rfp?.restore();
    rfp = null;
});

describe("csplus_flash_info", () => {
    it("asks for the signature and nothing destructive", async () => {
        rfp = stubRfp({ stdout: REAL_OUTPUT });

        await handler({ device: "RL78", tool: "e2l" });

        expect(rfp.argv()).toEqual(["-device", "RL78", "-tool", "e2l", "-sig"]);
        for (const destructive of ["-erase", "-erase-chip", "-program"]) {
            expect(rfp.argv()).not.toContain(destructive);
        }
    });

    it("adds only the extra reads that were asked for", async () => {
        rfp = stubRfp({ stdout: REAL_OUTPUT });

        await handler({ device: "RL78", tool: "e2l", checksum: true, flashOptions: true });

        expect(rfp.argv()).toContain("-checksum");
        expect(rfp.argv()).toContain("-read-flashoptions");
        expect(rfp.argv()).not.toContain("-blankcheck");
    });

    it("parses the part number, boot firmware, emulator and memory map", async () => {
        rfp = stubRfp({ stdout: REAL_OUTPUT });

        const payload = JSON.parse(textOf(await handler({ device: "RL78", tool: "e2l" })));

        expect(payload.connected).toBe(true);
        expect(payload.device).toBe("R5F1XXXX");
        expect(payload.bootFirmwareVersion).toBe("V3.03");
        expect(payload.emulator).toEqual({ model: "E2 emulator Lite", serial: "9XX000000X" });
        expect(payload.memory).toEqual([
            {
                start: "0x00000000",
                end: "0x0000FFFF",
                region: "Code Flash 1 (Block Size: 1 KB)",
                sizeBytes: 65536,
            },
            {
                start: "0x000F1000",
                end: "0x000F1FFF",
                region: "Data Flash 1 (Block Size: 1 KB)",
                sizeBytes: 4096,
            },
        ]);
    });

    it("reads the boot firmware from rfp-cli V1.03, which drops the word Boot", async () => {
        // Captured on an E2 Lite with rfp-cli V1.03: the Signature line says
        // "Firmware Version", and the emulator's own "Tool Firmware Version"
        // comes first -- that one must not be taken for the device's.
        rfp = stubRfp({
            stdout: REAL_OUTPUT.replace("Boot Firmware Version: V3.03", "Firmware Version: V3.03"),
        });

        const payload = JSON.parse(textOf(await handler({ device: "RL78", tool: "e2l" })));

        expect(payload.bootFirmwareVersion).toBe("V3.03");
    });

    it("omits the optional sections that were not requested", async () => {
        rfp = stubRfp({ stdout: REAL_OUTPUT });

        const payload = JSON.parse(textOf(await handler({ device: "RL78", tool: "e2l" })));

        expect(payload).not.toHaveProperty("blank");
        expect(payload).not.toHaveProperty("checksum");
        expect(payload).not.toHaveProperty("flashOptions");
    });

    it("reports a wedged emulator as an error, not as connected", async () => {
        // The failure that matters: after a debug-command timeout the E2 Lite
        // stays claimed, and only a physical USB replug clears it. Coming back
        // as a success with device null would read as "no chip attached".
        rfp = stubRfp({
            exitCode: 1,
            stdout: "[Error] E3000204: An error occurred while communicating with the tool.",
        });

        const result = await handler({ device: "RL78", tool: "e2l" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Could not read the target/);
        expect(textOf(result)).toMatch(/E3000204/);
    });
});
