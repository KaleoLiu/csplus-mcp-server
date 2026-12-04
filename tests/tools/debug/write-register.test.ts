import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import type { IsClient } from "../../../src/core/is-client.js";
import * as writeRegister from "../../../src/tools/debug/csplus-write-register.js";

/**
 * `debugger.Register.SetValue` returns False when it refuses, rather than
 * raising: writing "not_a_register" returns
 * False and nothing else happens. Untranslated, that is a write reported as
 * successful -- so the script raises on False, and the value is read back here
 * because acceptance and effect are different claims.
 */

const handler = writeRegister.createHandler(loadConfig());

function text(result: Awaited<ReturnType<typeof handler>>): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

/** `readBack` is what GetRegister will answer after the write. */
function stubSession(options: { running?: boolean; readBack?: number; setFails?: string }): {
    writes: Array<{ name: string; value: number }>;
} {
    const writes: Array<{ name: string; value: number }> = [];
    const client = {
        sendCommand: async (leader: string) => {
            if (leader === "IsDebugSessionRunning") return options.running ? "running" : "break";
            if (leader === "GetRegister") return `0x${(options.readBack ?? 0).toString(16)}`;
            return "";
        },
        send: async () => "",
    } as unknown as IsClient;

    const daemon: Partial<CsPlusDaemon> = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () => client,
        runScriptCommand: async (op: string, params?: Record<string, unknown>) => {
            if (op === "setRegister") {
                if (options.setFails) throw new Error(options.setFails);
                writes.push({ name: params?.name as string, value: params?.value as number });
            }
            return { seq: 0, ok: true, error: null, execMs: 1 };
        },
    };

    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    const session = getDebugSession(loadConfig()) as any;
    session.daemon = daemon as CsPlusDaemon;
    session.sessionId = "0";
    return { writes };
}

describe("csplus_write_register", () => {
    it("writes a general-purpose register and confirms the read-back", async () => {
        const { writes } = stubSession({ readBack: 0xbeef });

        const result = await handler({ register: "de", value: 0xbeef });

        expect(result.isError).toBeFalsy();
        expect(writes).toEqual([{ name: "de", value: 0xbeef }]);
        expect(text(result)).toMatch(/"verified": true/);
        expect(text(result)).toMatch(/0xBEEF/);
    });

    it("reports a masked register as unverified rather than as written", async () => {
        // CS+ takes the write, the device keeps something else. Saying "wrote
        // 0xFF" would be a claim about a value that is not in the register.
        const { writes } = stubSession({ readBack: 0x86 });

        const result = await handler({
            register: "psw",
            value: 0xff,
            allowControlRegister: true,
        });

        expect(result.isError).toBeFalsy();
        expect(writes).toHaveLength(1);
        expect(text(result)).toMatch(/"verified": false/);
        expect(text(result)).toMatch(/now reads 0x86/);
    });

    it("will not touch pc, sp or psw without allowControlRegister", async () => {
        const { writes } = stubSession({ readBack: 0x100 });

        for (const register of ["pc", "sp", "psw", "es", "cs"]) {
            const result = await handler({ register, value: 0x200 });
            expect(result.isError, register).toBe(true);
            expect(text(result)).toMatch(/allowControlRegister/);
        }
        expect(writes).toHaveLength(0);
    });

    it("surfaces a refused write instead of reporting success", async () => {
        const { writes } = stubSession({
            readBack: 0,
            setFails: 'CS+ rejected "setRegister": Register.SetValue returned False',
        });

        const result = await handler({ register: "not_a_register", value: 1 });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/returned False/);
        expect(writes).toHaveLength(0);
    });

    it("refuses to write while the target is running", async () => {
        const { writes } = stubSession({ running: true, readBack: 0 });

        const result = await handler({ register: "de", value: 1 });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/running/i);
        expect(writes).toHaveLength(0);
    });
});
