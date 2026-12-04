import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as flashVerify from "../../../src/tools/flash/csplus-flash-verify.js";
import { type RfpStub, stubRfp, textOf } from "../../helpers/rfp-stub.js";

/**
 * Verify writes nothing, so the interesting behaviour is the explanation it
 * gives on a mismatch. For example: programming the .mot with
 * rfp-cli gives device checksum 8D3B and matches, while a CS+ debug download of
 * the same project gives FDAC and fails with E1000010 -- because CS+ writes a
 * debug monitor the .mot does not contain. A mismatch straight after debugging
 * is expected, and a report that does not say so sends people hunting a board
 * fault that is not there.
 */

const handler = flashVerify.createHandler(loadConfig());
let dir = "";
let image = "";
let rfp: RfpStub | null = null;

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-verify-"));
    image = join(dir, "app.mot");
    writeFileSync(image, "S00600004844521B\nS9030000FC\n", "utf8");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

afterEach(() => {
    rfp?.restore();
    rfp = null;
});

describe("csplus_flash_verify", () => {
    it("refuses before touching the emulator when the image does not exist", async () => {
        rfp = stubRfp({ stdout: "should never run" });

        const result = await handler({
            device: "RL78",
            tool: "e2l",
            file: join(dir, "__absent__.mot"),
        });

        expect(result.isError).toBe(true);
        expect(rfp.calls).toHaveLength(0);
    });

    it("verifies and asks for the checksum and signature by default", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({ device: "RL78", tool: "e2l", file: image });

        expect(rfp.argv()).toEqual([
            "-device",
            "RL78",
            "-tool",
            "e2l",
            "-verify",
            "-checksum",
            "-sig",
            image,
        ]);
    });

    it("drops -checksum and -sig when they are turned off", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({ device: "RL78", tool: "e2l", file: image, showChecksum: false });

        expect(rfp.argv()).not.toContain("-checksum");
        expect(rfp.argv()).not.toContain("-sig");
        expect(rfp.argv()).toContain("-verify");
    });

    it("never writes: no -program or -erase reaches rfp-cli", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({ device: "RL78", tool: "e2l", file: image });

        expect(rfp.argv()).not.toContain("-program");
        expect(rfp.argv()).not.toContain("-erase");
        expect(rfp.argv()).not.toContain("-erase-chip");
    });

    it("says MATCHED on success", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        const result = await handler({ device: "RL78", tool: "e2l", file: image });

        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toMatch(/Verify MATCHED/);
    });

    it("explains that a mismatch right after debugging is expected", async () => {
        rfp = stubRfp({ exitCode: 1, stdout: "[Error] E1000010: Verify error" });

        const result = await handler({ device: "RL78", tool: "e2l", file: image });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Verify FAILED/);
        expect(textOf(result)).toMatch(/debug monitor/);
        expect(textOf(result)).toMatch(/csplus_flash_program/);
    });

    it("does not attach that explanation to a success", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        expect(textOf(await handler({ device: "RL78", tool: "e2l", file: image }))).not.toMatch(
            /debug monitor/,
        );
    });
});
