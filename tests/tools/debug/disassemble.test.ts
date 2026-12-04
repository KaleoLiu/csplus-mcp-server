import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as disassemble from "../../../src/tools/debug/csplus-disassemble.js";

/**
 * Disassembly goes through the script channel, because the socket has no
 * equivalent. The behaviour worth pinning is the "pc" convenience: CS+ would
 * never resolve "pc" as a symbol, so the tool reads the register first and then
 * reports which address it used -- without that, the answer is half missing.
 */

const handler = disassemble.createHandler(loadConfig());

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

interface StubOptions {
    rows?: Array<{ address: number; code: string; mnemonic: string }>;
    pc?: number;
}

function stub(options: StubOptions = {}): { ops: Array<Record<string, unknown>> } {
    const ops: Array<Record<string, unknown>> = [];
    const daemon: Partial<CsPlusDaemon> = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () =>
            ({
                sendCommand: async (leader: string) => {
                    if (leader === "IsDebugSessionRunning") return "break";
                    if (leader === "GetRegister") return (options.pc ?? 0x487a).toString(16);
                    return "";
                },
                send: async () => "",
            }) as unknown as IsClient,
        runScriptCommand: async (op: string, params?: Record<string, unknown>) => {
            ops.push({ op, ...params });
            return {
                seq: 0,
                ok: true,
                error: null,
                execMs: 3,
                data: op === "disassemble" ? (options.rows ?? []) : [],
            };
        },
    };
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
    return { ops };
}

const ROWS = [
    { address: 0x487a, code: "4066EF01", mnemonic: "CMP   !_power_saving,#1H" },
    { address: 0x487e, code: "DF07", mnemonic: "BNZ   $_update_display+0xd" },
];

describe("csplus_disassemble", () => {
    it("passes a symbol straight through to CS+", async () => {
        const { ops } = stub({ rows: ROWS });

        await handler({ address: "update_display", count: 2 });

        const call = ops.find((o) => o.op === "disassemble");
        expect(call?.address).toBe("update_display");
        expect(call?.count).toBe(2);
    });

    it('resolves "pc" to an address first, and says which one it used', async () => {
        const { ops } = stub({ rows: ROWS, pc: 0x487a });

        const payload = JSON.parse(textOf(await handler({ address: "pc" })));

        // CS+ cannot resolve "pc" itself, so what reaches it must be the address.
        expect(ops.find((o) => o.op === "disassemble")?.address).not.toBe("pc");
        expect(payload.from).toBe("pc");
        expect(payload.pc).toMatch(/487A/i);
    });

    it("does not report a pc field when the caller gave a real address", async () => {
        stub({ rows: ROWS });

        const payload = JSON.parse(textOf(await handler({ address: "0x487A" })));

        expect(payload).not.toHaveProperty("pc");
        expect(payload.from).toBe("0x487A");
    });

    it("formats the instructions with their address, bytes and mnemonic", async () => {
        stub({ rows: ROWS });

        const payload = JSON.parse(textOf(await handler({ address: "update_display" })));

        expect(payload.count).toBe(2);
        expect(payload.instructions[0].mnemonic).toBe("CMP   !_power_saving,#1H");
        expect(payload.instructions[0].code).toBe("4066EF01");
        expect(payload.instructions[0].address).toMatch(/487A/i);
    });

    it("suggests where to look when CS+ disassembles nothing", async () => {
        stub({ rows: [] });

        const result = await handler({ address: "no_such_symbol" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/csplus_map_analysis/);
        expect(textOf(result)).toMatch(/outside the mapped memory/);
    });

    it("trims surrounding whitespace rather than sending it to CS+", async () => {
        const { ops } = stub({ rows: ROWS });

        await handler({ address: "  main  " });

        expect(ops.find((o) => o.op === "disassemble")?.address).toBe("main");
    });
});
