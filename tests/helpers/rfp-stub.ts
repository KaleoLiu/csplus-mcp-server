import { vi } from "vitest";
import { RfpCli } from "../../src/core/rfp-cli.js";
import type { ProcessResult } from "../../src/utils/process-runner.js";

/**
 * Test seam for the flash tools.
 *
 * They construct their own `RfpCli` inside `createHandler`, so the way in is the
 * prototype. Stubbing `run` rather than `ProcessRunner` is deliberate: `run`
 * calls `exePath()`, which throws when rfp-cli is not installed, and a test that
 * only passes on a machine with Renesas Flash Programmer installed is not a test.
 *
 * Nothing here starts a process or touches an emulator.
 */

export interface RfpStub {
    /** Every argv the tool passed to rfp-cli, in order. */
    calls: string[][];
    /** The argv of the first (usually only) call. */
    argv(): string[];
    restore(): void;
}

export const FAKE_EXE = "C:\\fake\\rfp-cli.exe";

export function stubRfp(
    reply: Partial<ProcessResult> | ((argv: string[]) => Partial<ProcessResult>),
): RfpStub {
    const calls: string[][] = [];
    // Some tools report the resolved path, which would otherwise throw on a
    // machine with no Renesas Flash Programmer installed.
    const pathSpy = vi.spyOn(RfpCli.prototype, "exePath").mockReturnValue(FAKE_EXE);
    const spy = vi.spyOn(RfpCli.prototype, "run").mockImplementation(async (args: string[]) => {
        calls.push(args);
        const over = typeof reply === "function" ? reply(args) : reply;
        return {
            stdout: "",
            stderr: "",
            exitCode: 0,
            timedOut: false,
            durationMs: 5,
            ...over,
        } as ProcessResult;
    });

    return {
        calls,
        argv: () => calls[0] ?? [],
        restore: () => {
            spy.mockRestore();
            pathSpy.mockRestore();
        },
    };
}

export function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}
