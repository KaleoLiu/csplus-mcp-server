/**
 * Telling "no CS+ is running" apart from "one is running and ignoring you".
 *
 * These look identical from outside, and treating them as the same thing had a
 * real cost: csplus_cleanup force-killed a healthy CS+ that another process was
 * using, and a force-killed CS+ never disconnects its debug tool -- a physical
 * USB replug on an E2 Lite.
 *
 * The reason they look identical is that the Integration Service serves one
 * client. A second connection is accepted and then never answered, so a request
 * from anywhere else times out exactly as it would against nothing at all.
 * Measured on the real thing: the extra connect completed in about 2ms and then
 * heard nothing; later attempts did not complete at all.
 *
 * Both shapes are reproduced here against a local listener, so the distinction
 * is pinned without needing CS+ or the real port.
 */
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probeCsPlusSocket } from "../../src/core/daemon.js";

/** Short: every case here is local, and two of them are meant to time out. */
const PROBE_MS = 600;

let listener: Server | null = null;

afterEach(async () => {
    if (!listener) return;
    await new Promise<void>((resolve) => listener?.close(() => resolve()));
    listener = null;
});

/**
 * A listener on an ephemeral port; `reply` decides what it does with a line.
 *
 * `GetStatus` is answered here rather than left to the caller because it is not
 * a command anyone sends deliberately -- IsClient.connect() issues it as a
 * handshake and refuses to proceed unless the answer starts with "Ready for
 * input". Worth knowing: "connected" therefore already means "answered once",
 * which is why a CS+ busy with another client fails at connect rather than at
 * the command after it.
 */
async function listen(reply: ((line: string) => string | null) | null): Promise<number> {
    listener = createServer((socket) => {
        socket.on("data", (chunk) => {
            if (!reply) return; // accept, then never speak -- the "busy" shape
            for (const line of chunk.toString().split("\n")) {
                if (!line.trim()) continue;
                if (line.trim() === "GetStatus") {
                    socket.write("Ready for input\n");
                    continue;
                }
                const answer = reply(line);
                if (answer !== null) socket.write(`${answer}\n`);
            }
        });
    });
    await new Promise<void>((resolve) => listener?.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (typeof address === "string" || address === null) throw new Error("no port");
    return address.port;
}

/** A port nothing is listening on: bind one, then let it go. */
async function closedPort(): Promise<number> {
    const port = await listen(null);
    await new Promise<void>((resolve) => listener?.close(() => resolve()));
    listener = null;
    return port;
}

describe("probeCsPlusSocket", () => {
    it("reports absent only when the connection is actually refused", async () => {
        const port = await closedPort();
        await expect(probeCsPlusSocket(PROBE_MS, port)).resolves.toBe("absent");
    });

    it("reports busy when something accepts and then says nothing", async () => {
        /* The measured behaviour of a CS+ that already has a client. Calling this
           "absent" is what got a healthy one killed. */
        const port = await listen(null);
        await expect(probeCsPlusSocket(PROBE_MS, port)).resolves.toBe("busy");
    });

    it("reports serving when it answers", async () => {
        const port = await listen(() => "break");
        await expect(probeCsPlusSocket(PROBE_MS, port)).resolves.toBe("serving");
    });

    it("reports busy when it answers with a failure rather than a reply", async () => {
        /* Present but unable to help is still not absent, so it must not become
           grounds for killing anything. */
        const port = await listen(() => "Failed: E1710002 the debug tool is busy");
        await expect(probeCsPlusSocket(PROBE_MS, port)).resolves.toBe("busy");
    });
});
