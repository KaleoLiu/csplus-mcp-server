import { describe, expect, it } from "vitest";
import type { CsPlusConfig } from "../../src/config/types.js";
import type { CsPlusDaemon } from "../../src/core/daemon.js";
import { DebugSessionError, DebugSessionManager } from "../../src/core/debug-session.js";
import type { IsClient } from "../../src/core/is-client.js";

/**
 * These exercise the two fixes made to readMemoryBytes()/resume() during the
 * debug soak: a skipped/unreachable breakpoint
 * must produce a real timeout instead of an instant false "halted", and a
 * per-byte ReadMemory reply that comes back empty must never be silently
 * reported as a zero byte.
 *
 * DebugSessionManager talks to CS+ only through `this.daemon.requireClient()`,
 * so a fake daemon whose requireClient() returns a fake IsClient is enough to
 * drive it without a live CS+ process. `daemon` and `sessionId` are private in
 * the TS sense only; at runtime they are plain fields, which is what makes
 * this seam usable here without changing production code for testability.
 */

function makeSession(client: Partial<IsClient>): DebugSessionManager {
    const session = new DebugSessionManager({} as CsPlusConfig);
    const fakeDaemon = {
        hasSocket: true,
        hasScriptChannel: true,
        requireClient: () => client as IsClient,
    } as unknown as CsPlusDaemon;
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    (session as any).daemon = fakeDaemon;
    // biome-ignore lint/suspicious/noExplicitAny: same
    (session as any).sessionId = "0";
    return session;
}

describe("readMemoryBytes", () => {
    it("pairs the reply directly when every byte is unambiguous (exactly 2 hex chars each)", async () => {
        const calls: string[] = [];
        const session = makeSession({
            sendCommand: async (leader, ..._params) => {
                calls.push(leader);
                return "aabbccdd";
            },
        });

        const bytes = await session.readMemoryBytes(0xf1000, 4);

        expect(bytes).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);
        // Only the one bulk ReadMemory call -- the fast path never needs the fallback.
        expect(calls).toEqual(["ReadMemory"]);
    });

    it("falls back to per-byte reads when the reply is ambiguous, and reproduces bytes < 0x10", async () => {
        // Mirrors the csplus-debug-hardware skill, 1.6(3): CS+ formats each byte with %x, unpadded, so
        // 0x00 0x01 0x0F 0x10 0xFF 0x00 0x02 comes back as "01f10ff02" (9 chars),
        // not the 14 chars a paired read would need -- provably ambiguous.
        const bytes = [0x00, 0x01, 0x0f, 0x10, 0xff, 0x00, 0x02];
        const base = 0x2000;
        let bulkReads = 0;
        let perByteReads = 0;
        const session = makeSession({
            sendCommand: async (leader, ...params) => {
                if (leader !== "ReadMemory") throw new Error(`unexpected command ${leader}`);
                const [, addrHex, lengthHex] = params.map(String);
                const length = Number.parseInt(lengthHex, 16);
                if (length === bytes.length) {
                    bulkReads += 1;
                    return bytes.map((b) => b.toString(16)).join(""); // deliberately unpadded
                }
                perByteReads += 1;
                const offset = Number.parseInt(addrHex, 16) - base;
                return bytes[offset].toString(16); // unpadded single-byte reply too
            },
        });

        const got = await session.readMemoryBytes(base, bytes.length);

        expect(got).toEqual(bytes);
        expect(bulkReads).toBe(1);
        expect(perByteReads).toBe(bytes.length);
    });

    it("throws rather than reporting an empty per-byte reply as 0x00", async () => {
        const bytes = [0x01, 0x0f]; // ambiguous bulk reply forces the per-byte fallback
        const base = 0x3000;
        const session = makeSession({
            sendCommand: async (_leader, ...params) => {
                const [, addrHex, lengthHex] = params.map(String);
                const length = Number.parseInt(lengthHex, 16);
                if (length === bytes.length) return bytes.map((b) => b.toString(16)).join("");
                const offset = Number.parseInt(addrHex, 16) - base;
                return offset === 1 ? "" : bytes[offset].toString(16); // second byte: empty reply
            },
        });

        await expect(session.readMemoryBytes(base, bytes.length)).rejects.toThrow(
            DebugSessionError,
        );
        await expect(session.readMemoryBytes(base, bytes.length)).rejects.toThrow(
            /Refusing to report it as 0x00/,
        );
    });

    it("throws rather than reporting a malformed (non-hex) per-byte reply as 0x00", async () => {
        const bytes = [0x01, 0x0f];
        const base = 0x4000;
        const session = makeSession({
            sendCommand: async (_leader, ...params) => {
                const [, addrHex, lengthHex] = params.map(String);
                const length = Number.parseInt(lengthHex, 16);
                if (length === bytes.length) return bytes.map((b) => b.toString(16)).join("");
                const offset = Number.parseInt(addrHex, 16) - base;
                return offset === 0 ? "zz" : bytes[offset].toString(16); // garbage, not hex
            },
        });

        await expect(session.readMemoryBytes(base, bytes.length)).rejects.toThrow(
            DebugSessionError,
        );
    });
});

describe("resume(waitBreak)", () => {
    it("throws a clear timeout instead of resolving instantly when the target never halts", async () => {
        // Regression for the bug this soak found: ResumeDebugSession(...,True) can
        // ack in milliseconds while the target keeps running (every breakpoint
        // skipped, or none set). Taking that ack at face value reports "halted"
        // for a target that is still running. resume() must keep polling
        // IsDebugSessionRunning until the deadline instead of trusting the ack.
        const session = makeSession({
            send: async (_command: string) => "", // ResumeDebugSession ack
            sendCommand: async (leader) => {
                if (leader === "IsDebugSessionRunning") return "running"; // never halts
                throw new Error(`unexpected command ${leader}`);
            },
        });

        const timeoutMs = 300;
        const started = Date.now();
        await expect(session.resume(true, timeoutMs)).rejects.toThrow(DebugSessionError);
        const elapsed = Date.now() - started;

        // Must have actually waited out the deadline (polling), not returned instantly.
        expect(elapsed).toBeGreaterThanOrEqual(timeoutMs - 20);
        // ...and not run away well past it either.
        expect(elapsed).toBeLessThan(timeoutMs + 2000);
    });

    it("resolves promptly once the target genuinely halts", async () => {
        const session = makeSession({
            send: async (_command: string) => "",
            sendCommand: async (leader) => {
                if (leader === "IsDebugSessionRunning") return "halted";
                throw new Error(`unexpected command ${leader}`);
            },
        });

        const started = Date.now();
        await session.resume(true, 5000);
        const elapsed = Date.now() - started;

        expect(elapsed).toBeLessThan(1000);
    });

    it("does not poll at all when waitBreak is false", async () => {
        let isRunningCalls = 0;
        const session = makeSession({
            send: async (_command: string) => "",
            sendCommand: async (leader) => {
                if (leader === "IsDebugSessionRunning") {
                    isRunningCalls += 1;
                    return "running";
                }
                throw new Error(`unexpected command ${leader}`);
            },
        });

        await session.resume(false);

        expect(isRunningCalls).toBe(0);
    });
});

/**
 * A dropped connection must not leave anything claiming the session is still
 * there. Observed: after a run(waitForBreak) that never reached its
 * breakpoint, is-client tore the socket down, and every subsequent
 * csplus_debug_start reported success while launching nothing -- so the next
 * four measurements read "session would not start" and one read as a break that
 * never happened.
 */
describe("start() after the connection is gone", () => {
    function makeManagerWithDaemon(connected: boolean, launched: string[]): DebugSessionManager {
        const session = new DebugSessionManager({} as CsPlusConfig);
        const fakeDaemon = {
            start: async () => undefined,
            status: () => ({ connected }),
            // `connected` is the socket being reachable, which is what decides
            // whether the old session id still means anything. The relaunch that
            // follows a discard goes over the socket, so hasSocket stays true.
            hasSocket: true,
            hasScriptChannel: false,
            requireClient: () =>
                ({
                    sendCommand: async (leader: string) => {
                        launched.push(leader);
                        return "7";
                    },
                }) as unknown as IsClient,
        } as unknown as CsPlusDaemon;
        // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
        (session as any).daemon = fakeDaemon;
        // biome-ignore lint/suspicious/noExplicitAny: a session id left over from before the drop
        (session as any).sessionId = "0";
        return session;
    }

    it("discards a session id the daemon can no longer reach and launches a new one", async () => {
        const launched: string[] = [];
        const session = makeManagerWithDaemon(false, launched);

        const info = await session.start({ projectPath: "x.mtpj" });

        expect(launched).toContain("LaunchDebugSession");
        expect(info.sessionId).toBe("7");
    });

    it("still reuses a session id while the daemon is connected", async () => {
        const launched: string[] = [];
        const session = makeManagerWithDaemon(true, launched);

        const info = await session.start({ projectPath: "x.mtpj" });

        expect(launched).not.toContain("LaunchDebugSession");
        expect(info.sessionId).toBe("0");
    });
});
