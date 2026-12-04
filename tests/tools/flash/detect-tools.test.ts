import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as detectTools from "../../../src/tools/flash/csplus-detect-tools.js";
import { FAKE_EXE, type RfpStub, stubRfp, textOf } from "../../helpers/rfp-stub.js";

/**
 * The discovery tool. Two things are worth pinning: rfp-cli refuses to list
 * tools without a -device, and refuses to list interfaces without a -tool as
 * well, so the handler has to supply both or explain why it did not.
 *
 * ⚠️ This tool cannot tell a healthy emulator from a wedged one. After a
 * debug-command timeout the E2 Lite stays claimed, and -list-tools still reports
 * its serial because that read never reaches the firmware handshake. Only
 * csplus_flash_info, which really connects, returns E3000204.
 */

const LIST_TOOLS = [
    "Renesas Flash Programmer CLI V1.16",
    "",
    "[Tool]",
    "e1       E1 emulator",
    "e2       E2 emulator",
    "e2l      E2 emulator Lite",
    "  9XX000000X",
].join("\r\n");

const handler = detectTools.createHandler(loadConfig());
let rfp: RfpStub | null = null;

afterEach(() => {
    rfp?.restore();
    rfp = null;
});

describe("csplus_detect_tools", () => {
    it("defaults the family to RL78, because rfp-cli will not list tools without one", async () => {
        rfp = stubRfp({ stdout: LIST_TOOLS });

        await handler({});

        expect(rfp.argv()).toEqual(["-device", "RL78", "-list-tools"]);
    });

    it("reports the attached emulator and its serial", async () => {
        rfp = stubRfp({ stdout: LIST_TOOLS });

        const text = textOf(await handler({}));

        expect(text).toMatch(/E2 emulator Lite/);
        expect(text).toMatch(/9XX000000X/);
    });

    it("makes only one call when neither extra listing was asked for", async () => {
        rfp = stubRfp({ stdout: LIST_TOOLS });

        await handler({ device: "RL78" });

        expect(rfp.calls).toHaveLength(1);
    });

    it("lists interfaces with both switches when a tool is named", async () => {
        rfp = stubRfp({ stdout: LIST_TOOLS });

        await handler({ device: "RL78", tool: "e2l", listInterfaces: true });

        expect(rfp.calls).toHaveLength(2);
        expect(rfp.calls[1]).toEqual(["-device", "RL78", "-tool", "e2l", "-list-interfaces"]);
    });

    it("says why it skipped the interfaces rather than calling rfp-cli and failing", async () => {
        rfp = stubRfp({ stdout: LIST_TOOLS });

        const result = await handler({ device: "RL78", listInterfaces: true });

        expect(rfp.calls).toHaveLength(1);
        expect(textOf(result)).toMatch(/needs `tool` as well as `device`/);
    });

    it("adds the device-family listing only when requested", async () => {
        rfp = stubRfp({ stdout: LIST_TOOLS });

        await handler({ device: "RL78", listDevices: true });

        expect(rfp.calls).toHaveLength(2);
        expect(rfp.calls[1]).toEqual(["-list-devices"]);
    });

    it("always repeats that the family is not the part number", async () => {
        rfp = stubRfp({ stdout: LIST_TOOLS });

        const text = textOf(await handler({}));

        expect(text).toMatch(/family is not the part number/);
        expect(text).toContain(FAKE_EXE);
    });

    it("turns a missing rfp-cli into an error rather than throwing", async () => {
        rfp = stubRfp(() => {
            throw new Error("rfp-cli.exe not found. Install Renesas Flash Programmer");
        });

        const result = await handler({});

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/rfp-cli\.exe not found/);
    });
});
