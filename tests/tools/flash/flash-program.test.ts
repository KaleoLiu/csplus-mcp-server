import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as flashProgram from "../../../src/tools/flash/csplus-flash-program.js";
import { type RfpStub, stubRfp, textOf } from "../../helpers/rfp-stub.js";

/**
 * The step order matters and cannot be checked afterwards: -erase -program
 * -verify is a different operation from -program alone, and the image path must
 * come last.
 *
 * The part-number report is the important one. Measured 2026-08-05: an image
 * built for an R5F100LE programmed cleanly onto a different 64 KB RL78 part -- both are family
 * "RL78", both 64 KB, exit code 0, no warning. Echoing back the part rfp-cli
 * says it connected to is the only cross-check that exists on this path, so it
 * must not be dropped from the report.
 */

const handler = flashProgram.createHandler(loadConfig());
let dir = "";
let image = "";
let rfp: RfpStub | null = null;

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-flash-"));
    image = join(dir, "app.mot");
    writeFileSync(image, "S00600004844521B\nS9030000FC\n", "utf8");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

afterEach(() => {
    rfp?.restore();
    rfp = null;
});

describe("csplus_flash_program", () => {
    it("refuses before touching the emulator when the image does not exist", async () => {
        rfp = stubRfp({ stdout: "should never run" });

        const result = await handler({
            device: "RL78",
            tool: "e2l",
            file: join(dir, "__absent__.mot"),
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Image not found/);
        expect(rfp.calls).toHaveLength(0);
    });

    it("defaults to erase + program + verify, with the image last", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({ device: "RL78", tool: "e2l", file: image });

        expect(rfp.argv()).toEqual([
            "-device",
            "RL78",
            "-tool",
            "e2l",
            "-erase",
            "-program",
            "-verify",
            image,
        ]);
    });

    it("drops -erase and -verify when they are skipped, keeping -program", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({
            device: "RL78",
            tool: "e2l",
            file: image,
            skipErase: true,
            skipVerify: true,
        });

        expect(rfp.argv()).not.toContain("-erase");
        expect(rfp.argv()).not.toContain("-verify");
        expect(rfp.argv()).toContain("-program");
    });

    it("adds -run before the image when asked to release reset", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        await handler({ device: "RL78", tool: "e2l", file: image, runAfter: true });

        const argv = rfp.argv();
        expect(argv).toContain("-run");
        expect(argv.indexOf("-run")).toBeLessThan(argv.indexOf(image));
    });

    it("reports the part rfp-cli connected to, and says the family check is not enough", async () => {
        rfp = stubRfp({
            stdout: ["Connecting the target device", "Connected to R5F1XXXX", ""].join("\n"),
        });

        const result = await handler({ device: "RL78", tool: "e2l", file: image });

        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toMatch(/Programmed onto: R5F1XXXX/);
        expect(textOf(result)).toMatch(/only the family/);
    });

    it("names the steps it actually performed, not the ones it skipped", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        const result = await handler({
            device: "RL78",
            tool: "e2l",
            file: image,
            skipVerify: true,
        });

        expect(textOf(result)).toMatch(/\(erase \+ program\)/);
    });

    it("fails as isError with the error line surfaced", async () => {
        rfp = stubRfp({
            exitCode: 1,
            stdout: "[Error] E1000011: A write error occurred in the device.",
        });

        const result = await handler({ device: "RL78", tool: "e2l", file: image });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Flash FAILED/);
        expect(textOf(result)).toMatch(/E1000011/);
    });
});

/** One S1 record: count, 16-bit address, data, ones'-complement checksum. */
function s1(address: number, bytes: number[]): string {
    const count = 2 + bytes.length + 1;
    const all = [count, address >> 8, address & 0xff, ...bytes];
    const sum = all.reduce((a, b) => a + b, 0);
    const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
    return `S1${all.map(hex).join("")}${hex(~sum & 0xff)}`;
}

/**
 * 0x84 at 0x000C3 enables on-chip debug WITHOUT erasing flash on a security-ID
 * mismatch: a later mismatch locks the chip permanently (CLAUDE.md 0). The decoder
 * existed already; the tool that commits images to silicon never consulted it.
 */
describe("csplus_flash_program and the on-chip-debug option byte", () => {
    function imageWithOcd(value: number): string {
        const path = join(dir, `ocd-${value.toString(16)}.mot`);
        const lines = ["S00600004844521B", s1(0x00c0, [0xef, 0xff, 0xe8, value]), "S9030000FC"];
        writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
        return path;
    }

    it("refuses an 0x84 image before touching the emulator", async () => {
        rfp = stubRfp({ stdout: "should never run" });

        const result = await handler({ device: "RL78", tool: "e2l", file: imageWithOcd(0x84) });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Refused.*0x84/s);
        expect(textOf(result)).toMatch(/Nothing was programmed/);
        expect(rfp.calls).toHaveLength(0);
    });

    it("programs it when the risk is accepted explicitly", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        const result = await handler({
            device: "RL78",
            tool: "e2l",
            file: imageWithOcd(0x84),
            allowPermanentLockRisk: true,
        });

        expect(result.isError).toBeFalsy();
        expect(rfp.calls).toHaveLength(1);
    });

    it("programs an 0x85 image and says what the byte means", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });

        const result = await handler({ device: "RL78", tool: "e2l", file: imageWithOcd(0x85) });

        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toMatch(/0x000C3 = 0x85/);
    });

    it("says the check did not happen for a format it cannot read", async () => {
        rfp = stubRfp({ stdout: "Operation successful" });
        const hex = join(dir, "app.hex");
        writeFileSync(hex, ":00000001FF\n", "utf8");

        const result = await handler({ device: "RL78", tool: "e2l", file: hex });

        expect(textOf(result)).toMatch(/Option bytes NOT checked/);
    });
});
