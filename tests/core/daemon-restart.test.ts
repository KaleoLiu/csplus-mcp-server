import { describe, expect, it } from "vitest";
import type { CsPlusConfig } from "../../src/config/types.js";
import { CsPlusDaemon, DaemonError } from "../../src/core/daemon.js";

/**
 * When a socket command times out, is-client destroys the socket but CubeSuite+.exe
 * keeps running. start() used to see the live child, decide the daemon was already
 * up, and hand back a disconnected client -- so the caller's next command failed
 * with "No CS+ daemon is running" right after a start that reported success.
 *
 * The socket cannot simply be reattached: it went because CS+ stopped servicing
 * it, so the only honest recovery is to put that CS+ down and start a fresh one.
 */
function daemonWith(fields: Record<string, unknown>): CsPlusDaemon {
    const daemon = new CsPlusDaemon({} as CsPlusConfig);
    for (const [key, value] of Object.entries(fields)) {
        // biome-ignore lint/suspicious/noExplicitAny: reaching past private for a test seam
        (daemon as any)[key] = value;
    }
    return daemon;
}

describe("CsPlusDaemon.start with a live CS+", () => {
    it("stops the stale CS+ when its connection is gone instead of reusing it", async () => {
        let stopped = 0;
        const daemon = daemonWith({
            child: { exitCode: null, pid: 1234 },
            client: { connected: false },
            projectPath: "p.mtpj",
        });
        // biome-ignore lint/suspicious/noExplicitAny: replace the real teardown
        (daemon as any).stop = async () => {
            stopped += 1;
            // biome-ignore lint/suspicious/noExplicitAny: mimic a real stop
            (daemon as any).child = null;
        };

        // It restarts, then fails on the missing project file -- which is proof
        // enough that it went down the spawn path rather than returning status().
        await expect(daemon.start({ projectPath: "p.mtpj" })).rejects.toThrow(DaemonError);
        expect(stopped).toBe(1);
    });

    /**
     * The socket-less case, and the reason this one matters: without the
     * Integration Service `client` is ALWAYS null, so testing the socket alone
     * declared every healthy daemon dead. Each start() then tore CS+ down and
     * relaunched it -- ~20s, plus a disconnect and reconnect of the emulator, for
     * a daemon whose script channel was serving perfectly. Every extra cycle is
     * another chance at the wedge that has no software recovery.
     */
    it("reuses a CS+ that has no socket but is serving its script channel", async () => {
        let stopped = 0;
        const daemon = daemonWith({
            child: { exitCode: null, pid: 1234 },
            client: null,
            cmdPath: "C:/tmp/command.json",
            projectPath: "p.mtpj",
        });
        // biome-ignore lint/suspicious/noExplicitAny: would signal a needless restart
        (daemon as any).stop = async () => {
            stopped += 1;
        };

        const status = await daemon.start({ projectPath: "p.mtpj" });

        expect(stopped).toBe(0);
        expect(status.connected).toBe(false);
        expect(status.channels).toEqual(["script"]);
    });

    it("reuses a CS+ whose connection is still up", async () => {
        let stopped = 0;
        const daemon = daemonWith({
            child: { exitCode: null, pid: 1234 },
            client: { connected: true },
            projectPath: "p.mtpj",
        });
        // biome-ignore lint/suspicious/noExplicitAny: would signal a needless restart
        (daemon as any).stop = async () => {
            stopped += 1;
        };

        const status = await daemon.start({ projectPath: "p.mtpj" });

        expect(status.connected).toBe(true);
        expect(stopped).toBe(0);
    });

    it("still refuses a different project outright", async () => {
        const daemon = daemonWith({
            child: { exitCode: null, pid: 1234 },
            client: { connected: false },
            projectPath: "one.mtpj",
        });

        await expect(daemon.start({ projectPath: "two.mtpj" })).rejects.toThrow(
            /already running for a different project/,
        );
    });
});
