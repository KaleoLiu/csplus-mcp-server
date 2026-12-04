import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as listSfr from "../../../src/tools/debug/csplus-list-sfr.js";

/**
 * These lived in breakpoint-control.test.ts, which is where csplus_list_sfr's
 * only coverage sat until this split -- unfindable by filename, and counted as
 * untested by anyone auditing coverage that way.
 *
 * The tool exists because csplus_read_memory cannot reach the SFR range and
 * fails by returning a plausible wrong value rather than an error (measured
 * 2026-08-07). debugger.GetIORList returns all registers of the part (488 on one tested part)
 * with their current values, so "what is this peripheral doing" is one call.
 */

const sfr = listSfr.createHandler(loadConfig());

function text(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

function stub(iors: unknown[]): void {
    const daemon: Partial<CsPlusDaemon> = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () =>
            ({
                sendCommand: async (leader: string) =>
                    leader === "IsDebugSessionRunning" ? "break" : "",
                send: async () => "",
            }) as unknown as IsClient,
        runScriptCommand: async (op: string) => ({
            seq: 0,
            ok: true,
            error: null,
            execMs: 1,
            data: op === "getIorList" ? iors : [],
        }),
    };
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
}

describe("csplus_list_sfr", () => {
    const IORS = [
        { name: "PM0", value: "255", type: "SFR", size: "1", address: "0xfff20", category: "PORT" },
        { name: "PM1", value: "255", type: "SFR", size: "1", address: "0xfff21", category: "PORT" },
        { name: "ADM0", value: "0", type: "SFR", size: "1", address: "0xfff30", category: "ADC" },
    ];

    it("reports the total, the categories and the matches separately", async () => {
        stub(IORS);

        const payload = JSON.parse(text(await sfr({ nameContains: "pm" })));

        expect(payload.total).toBe(3);
        expect(payload.matched).toBe(2);
        expect(payload.categories).toEqual(["ADC", "PORT"]);
        expect(payload.registers.map((r: { name: string }) => r.name)).toEqual(["PM0", "PM1"]);
    });

    it("points at the evaluator, not at read_memory, for reading one again", async () => {
        stub(IORS);

        const payload = JSON.parse(text(await sfr({})));

        expect(payload.note).toMatch(/csplus_evaluate_expression/);
        expect(payload.note).toMatch(/cannot reach the SFR range/);
    });

    it("explains an empty result instead of returning nothing", async () => {
        stub([]);

        const result = await sfr({ category: "NOSUCH" });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/No registers in category/);
    });
});
