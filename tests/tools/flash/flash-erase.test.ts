import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as flashErase from "../../../src/tools/flash/csplus-flash-erase.js";
import { type RfpStub, stubRfp, textOf } from "../../helpers/rfp-stub.js";

/**
 * The most destructive tool in the server: it wipes the target. What is worth
 * pinning is which switch it chooses, because -erase and -erase-chip differ in
 * whether the flash options go with the program, and there is no undo.
 */

const handler = flashErase.createHandler(loadConfig());
let rfp: RfpStub | null = null;

afterEach(() => {
    rfp?.restore();
    rfp = null;
});

describe("csplus_flash_erase", () => {
    it("erases blocks only, unless asked for the whole chip", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({ device: "RL78", tool: "e2l" });

        expect(rfp.argv()).toContain("-erase");
        expect(rfp.argv()).not.toContain("-erase-chip");
    });

    it("uses -erase-chip when eraseChip is set, and not both switches", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({ device: "RL78", tool: "e2l", eraseChip: true });

        expect(rfp.argv()).toContain("-erase-chip");
        expect(rfp.argv()).not.toContain("-erase");
    });

    it("passes the connection through ahead of the action", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({
            device: "RL78",
            tool: "e2l",
            toolSerial: "9XX000000X",
            interface: "uart1",
        });

        expect(rfp.argv()).toEqual([
            "-device",
            "RL78",
            "-tool",
            "e2l:9XX000000X",
            "-interface",
            "uart1",
            "-erase",
        ]);
    });

    it("reports success as a plain result", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        const result = await handler({ device: "RL78", tool: "e2l" });

        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toMatch(/Erase SUCCEEDED/);
    });

    it("reports a failure as isError, with the reason visible rather than only in the dump", async () => {
        // The wedged-emulator case, which is the one a caller will actually hit.
        rfp = stubRfp({
            exitCode: 1,
            stdout: "[Error] E3000204: An error occurred while communicating with the tool.",
        });

        const result = await handler({ device: "RL78", tool: "e2l" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Erase FAILED/);
        expect(textOf(result)).toMatch(/Errors:/);
        expect(textOf(result)).toMatch(/E3000204/);
    });

    it("turns a missing rfp-cli into an error rather than throwing", async () => {
        rfp = stubRfp(() => {
            throw new Error("rfp-cli.exe not found. Install Renesas Flash Programmer");
        });

        const result = await handler({ device: "RL78", tool: "e2l" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/rfp-cli\.exe not found/);
    });
});
