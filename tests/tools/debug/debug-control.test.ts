import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import type { CsPlusDaemon } from "../../../src/core/daemon.js";
import { getDebugSession } from "../../../src/core/debug-session.js";
import { type IsClient, IsProtocolError } from "../../../src/core/is-client.js";
import * as debugControl from "../../../src/tools/debug/csplus-debug-control.js";

/**
 * csplus_debug_control used to answer a lost connection with isError:false and a
 * "warning" field. Callers check isError, so that reads as a success -- and a
 * pc:null next to it looks like "PC could not be read", not "nothing ran". It
 * cost a wrong hardware conclusion during the LCD probe: a run that never
 * reached its breakpoint and tore the session down was recorded as the
 * breakpoint being hit, which turned "the I2C slave answered" into "the slave
 * NACKed".
 */

const handler = debugControl.createHandler(loadConfig());

function text(result: Awaited<ReturnType<typeof handler>>): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

/** Drive the shared session through a fake daemon, as debug-session.test.ts does. */
function stubDaemon(daemon: Partial<CsPlusDaemon>): void {
    // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
    (getDebugSession(loadConfig()) as any).daemon = daemon as CsPlusDaemon;
    // biome-ignore lint/suspicious/noExplicitAny: same
    (getDebugSession(loadConfig()) as any).sessionId = "0";
}

describe("csplus_debug_control continue", () => {
    it("continues through the script channel, not ResumeDebugSession", async () => {
        // The distinction is the whole feature: ResumeDebugSession restarts from
        // reset, so routing "continue" to it would silently throw away the RAM
        // write the caller just made at the breakpoint.
        const sent: string[] = [];
        const scriptOps: string[] = [];
        stubDaemon({
            hasSocket: true,
            hasScriptChannel: true,
            requireClient: () =>
                ({
                    sendCommand: async (leader: string) => {
                        sent.push(leader);
                        if (leader === "IsDebugSessionRunning") return "break";
                        if (leader === "GetRegister") return "0x792";
                        return "";
                    },
                    send: async (line: string) => {
                        sent.push(line.split(",")[0]);
                        return "";
                    },
                }) as unknown as IsClient,
            runScriptCommand: async (op: string) => {
                scriptOps.push(op);
            },
        });

        const result = await handler({ action: "continue" });

        expect(result.isError).toBeFalsy();
        expect(scriptOps).toEqual(["go"]);
        expect(sent).not.toContain("ResumeDebugSession");
        expect(text(result)).toMatch(/"ranFrom": "current PC"/);
    });

    it("refuses when the target is already running", async () => {
        // Go() on a running target is meaningless, and answering "ok" would let a
        // caller believe a halt-change-continue cycle happened when none did.
        const scriptOps: string[] = [];
        stubDaemon({
            hasSocket: true,
            hasScriptChannel: true,
            requireClient: () =>
                ({
                    sendCommand: async (leader: string) =>
                        leader === "IsDebugSessionRunning" ? "running" : "",
                    send: async () => "",
                }) as unknown as IsClient,
            runScriptCommand: async (op: string) => {
                scriptOps.push(op);
            },
        });

        const result = await handler({ action: "continue" });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/already running/i);
        expect(scriptOps).toEqual([]);
    });
});

describe("csplus_debug_control stepOver / stepOut", () => {
    it.each([
        ["stepOver", "stepOver"],
        ["stepOut", "stepOut"],
    ])("routes %s through the script channel", async (action, op) => {
        // The socket has StepIn only, and StepIn steps INTO the call -- which is
        // how the source-line stepper ends up trapped in a busy-wait loop it
        // cannot walk out of. Routing these to it would silently do the wrong
        // thing rather than fail.
        const sent: string[] = [];
        const scriptOps: string[] = [];
        stubDaemon({
            hasSocket: true,
            hasScriptChannel: true,
            requireClient: () =>
                ({
                    sendCommand: async (leader: string) => {
                        sent.push(leader);
                        if (leader === "IsDebugSessionRunning") return "break";
                        if (leader === "GetRegister") return "0x243";
                        return "";
                    },
                    send: async () => "",
                }) as unknown as IsClient,
            runScriptCommand: async (o: string) => {
                scriptOps.push(o);
            },
        });

        const result = await handler({ action });

        expect(result.isError).toBeFalsy();
        expect(scriptOps).toEqual([op]);
        expect(sent).not.toContain("StepIn");
    });
});

describe("csplus_debug_control run(waitForBreak)", () => {
    it("reports a lost connection as an error, not as a result with a warning", async () => {
        // The socket wait times out -- is-client reports that as a "timed out"
        // protocol error and closes the connection -- so the recovery pause then
        // fails too. That is the sessionLost path.
        let waited = false;
        stubDaemon({
            hasSocket: true,
            hasScriptChannel: true,
            requireClient: () => {
                if (!waited) {
                    waited = true;
                    return {
                        send: async () => {
                            throw new IsProtocolError(
                                '"ResumeDebugSession" timed out after 50ms. CS+ may be blocked.',
                            );
                        },
                    } as unknown as IsClient;
                }
                throw new Error("connection closed");
            },
        });

        const result = await handler({ action: "run", waitForBreak: true, waitTimeoutMs: 50 });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/stopped answering|connection was closed/i);
        // The point of the fix: nothing here may read as an observation.
        expect(text(result)).not.toMatch(/"targetState"/);
        expect(text(result)).toMatch(/Nothing was observed/);
    });

    it("keeps a plain missed breakpoint as a success with a warning", async () => {
        // The wait expires but the target halts: the session is still usable, so
        // this stays a result -- callers can still read PC and variables.
        //
        // The mock used to have no `send`, so resume() threw a TypeError -- and
        // the tool's catch-everything read that as "the wait expired". This test
        // passed through the very mechanism that misreported real failures. The
        // run is now acknowledged and the wait genuinely expires.
        let running = true;
        stubDaemon({
            hasSocket: true,
            hasScriptChannel: true,
            requireClient: () =>
                ({
                    send: async () => "",
                    sendCommand: async (leader: string) => {
                        if (leader === "IsDebugSessionRunning")
                            return running ? "running" : "break";
                        if (leader === "SuspendDebugSession") {
                            running = false;
                            return "";
                        }
                        if (leader === "GetRegister") return "1234";
                        return "";
                    },
                }) as unknown as IsClient,
        });

        const result = await handler({ action: "run", waitForBreak: true, waitTimeoutMs: 50 });

        expect(result.isError).toBeFalsy();
        expect(text(result)).toMatch(/No breakpoint was reached/);
        expect(text(result)).not.toMatch(/stopped answering/);
        expect(text(result)).toMatch(/"pc": "0x1234"/);
    });

    /**
     * The fabrication itself. With "run" unported, resume() failed before running
     * anything, and the catch reported: target halted, ran from reset, wait
     * expired. Nothing had been reset, run or waited for.
     */
    it("reports a run that failed to start as a failure, not as a wait that expired", async () => {
        stubDaemon({
            hasSocket: true,
            hasScriptChannel: true,
            requireClient: () =>
                ({
                    send: async () => {
                        throw new Error("CS+ refused the run for some other reason");
                    },
                    sendCommand: async () => "break",
                }) as unknown as IsClient,
        });

        const result = await handler({ action: "run", waitForBreak: true, waitTimeoutMs: 50 });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/refused the run/);
        expect(text(result)).not.toMatch(/ranFrom|No breakpoint was reached/);
    });
});
