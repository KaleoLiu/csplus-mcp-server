import { describe, expect, it } from "vitest";
import {
    type ConnectionOptions,
    connectionArgs,
    DEFAULT_DEVICE_FAMILY,
    summariseRfp,
} from "../../src/core/rfp-cli.js";
import type { ProcessResult } from "../../src/utils/process-runner.js";

/**
 * The argv builder behind every flash tool, and the outcome summariser they all
 * share. These matter more than they look: the flash tools are the destructive
 * ones, and rfp-cli validates only the device FAMILY. Measured 2026-08-05 -- an
 * image built for an R5F100LE programmed cleanly onto a different 64 KB RL78 part, exit code 0,
 * no warning -- so a wrong switch here does not fail loudly, it flashes the
 * wrong thing quietly.
 */

const base: ConnectionOptions = { device: "RL78", tool: "e2l" };

function processResult(over: Partial<ProcessResult> = {}): ProcessResult {
    return {
        stdout: "",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        durationMs: 10,
        ...over,
    } as ProcessResult;
}

describe("connectionArgs", () => {
    it("always emits -device and -tool, in that order", () => {
        expect(connectionArgs(base)).toEqual(["-device", "RL78", "-tool", "e2l"]);
    });

    it("appends the serial to the tool with a colon rather than a separate switch", () => {
        // rfp-cli has no -toolserial; disambiguating two identical emulators is
        // done as "e2l:9XX000000X".
        expect(connectionArgs({ ...base, toolSerial: "9XX000000X" })).toEqual([
            "-device",
            "RL78",
            "-tool",
            "e2l:9XX000000X",
        ]);
    });

    it("omits every optional switch that was not given", () => {
        const args = connectionArgs(base);
        for (const flag of ["-interface", "-speed", "-voltage", "-widevoltage", "-osc"]) {
            expect(args).not.toContain(flag);
        }
    });

    it("emits each optional switch when given, with its value", () => {
        const args = connectionArgs({
            ...base,
            interface: "uart1",
            speed: "1000000",
            voltage: 3.3,
            wideVoltage: true,
            oscillator: "20",
        });
        expect(args).toEqual([
            "-device",
            "RL78",
            "-tool",
            "e2l",
            "-interface",
            "uart1",
            "-speed",
            "1000000",
            "-voltage",
            "3.3",
            "-widevoltage",
            "-osc",
            "20",
        ]);
    });

    it("emits -voltage 0 rather than dropping it", () => {
        // A falsy-but-meaningful value: `if (options.voltage)` would silently
        // stop supplying the switch.
        expect(connectionArgs({ ...base, voltage: 0 })).toContain("-voltage");
        expect(connectionArgs({ ...base, voltage: 0 })).toContain("0");
    });

    it("does not emit -widevoltage when it is explicitly false", () => {
        expect(connectionArgs({ ...base, wideVoltage: false })).not.toContain("-widevoltage");
    });

    it("names RL78 as the default family, since G13 has no entry of its own", () => {
        expect(DEFAULT_DEVICE_FAMILY).toBe("RL78");
    });
});

describe("summariseRfp", () => {
    it("calls exit code 0 a success", () => {
        expect(summariseRfp(processResult({ stdout: "Operation successful" })).success).toBe(true);
    });

    it("calls a non-zero exit a failure", () => {
        expect(summariseRfp(processResult({ exitCode: 1 })).success).toBe(false);
    });

    it("calls a timeout a failure even when the exit code is 0", () => {
        // A killed process can still report 0. Unlike CS+ (which always exits 0),
        // rfp-cli's code is meaningful -- but not when we cut it short.
        expect(summariseRfp(processResult({ exitCode: 0, timedOut: true })).success).toBe(false);
    });

    it("extracts the bracketed error lines rfp-cli actually produces", () => {
        // Regression: the original pattern was anchored on a bare "Error:", so
        // it matched none of rfp-cli's real output, which always brackets the
        // prefix. Every genuine failure summarised as zero error lines.
        const outcome = summariseRfp(
            processResult({
                exitCode: 1,
                stdout: [
                    "Connecting the tool (E2 emulator Lite)",
                    "[Error] E3000204: An error occurred while communicating with the tool.",
                    "Disconnecting the tool",
                ].join("\r\n"),
            }),
        );
        expect(outcome.errorLines).toEqual([
            "[Error] E3000204: An error occurred while communicating with the tool.",
        ]);
    });

    it("merges stderr into the output rather than losing it", () => {
        const outcome = summariseRfp(
            processResult({ stdout: "on stdout", stderr: "on stderr", exitCode: 1 }),
        );
        expect(outcome.output).toContain("on stdout");
        expect(outcome.output).toContain("on stderr");
    });

    it("recognises the other shapes too, and only those", () => {
        const outcome = summariseRfp(
            processResult({
                exitCode: 1,
                stdout: [
                    "[Error] This device does not support Read memory",
                    "Error: something went wrong",
                    "Error(E1000011)",
                    "Erase failed",
                    "Errors: 0", // a count, not an error
                    "No errors were found", // a denial, not an error
                    "Operation successful",
                ].join("\n"),
            }),
        );
        expect(outcome.errorLines).toEqual([
            "[Error] This device does not support Read memory",
            "Error: something went wrong",
            "Error(E1000011)",
            "Erase failed",
        ]);
    });

    it("returns an empty error list when nothing looks like an error", () => {
        expect(summariseRfp(processResult({ stdout: "Operation successful" })).errorLines).toEqual(
            [],
        );
    });
});
