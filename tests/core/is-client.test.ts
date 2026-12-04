import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
    IsClient,
    IsConnectionError,
    parseListReply,
    parseMapReply,
    pyBool,
    toHex,
    unescapeValue,
} from "../../src/core/is-client.js";

describe("pyBool", () => {
    it("capitalises the way CS+'s Python side expects", () => {
        // csplus-debug-hardware skill, 1.6(1): sending JS's lowercase "true" is
        // silently read as False.
        expect(pyBool(true)).toBe("True");
        expect(pyBool(false)).toBe("False");
    });
});

describe("toHex", () => {
    it("has no 0x prefix and truncates fractional input", () => {
        expect(toHex(255)).toBe("ff");
        expect(toHex(4096.9)).toBe("1000");
    });
});

describe("unescapeValue / parseListReply / parseMapReply", () => {
    it("unescapes CS+'s entity-style escapes", () => {
        expect(unescapeValue("a&quot;b&#13;&#10;c&amp;d")).toBe('a"b\r\nc&d');
    });

    it("parses a list reply", () => {
        expect(parseListReply('"one""two""three"')).toEqual(["one", "two", "three"]);
    });

    it("parses a map reply", () => {
        expect(parseMapReply('"k1":"v1""k2":"v2"')).toEqual({ k1: "v1", k2: "v2" });
    });
});

/** Minimal line-based fake CS+ socket server for exercising IsClient's transport layer. */
function startFakeServer(
    onLine: (line: string, socket: Socket) => void,
): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
        const server = createServer((socket) => {
            let buf = "";
            socket.setEncoding("utf-8");
            // The client destroys its end once it detects a timeout; a subsequent
            // write here (simulating a stale late reply) then lands on an already-
            // closed socket. That is exactly the scenario under test, so it must not
            // crash the test process as an unhandled error.
            socket.on("error", () => {});
            socket.on("data", (chunk: string) => {
                buf += chunk;
                let index = buf.indexOf("\n");
                while (index !== -1) {
                    const line = buf.slice(0, index);
                    buf = buf.slice(index + 1);
                    onLine(line, socket);
                    index = buf.indexOf("\n");
                }
            });
        });
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            resolve({ server, port });
        });
    });
}

describe("IsClient timeout handling", () => {
    let server: Server | null = null;
    let client: IsClient | null = null;

    afterEach(async () => {
        client?.close();
        client = null;
        await new Promise<void>((resolve) => {
            if (!server) return resolve();
            server.close(() => resolve());
            server = null;
        });
    });

    it("closes the connection on a command timeout instead of leaving it able to desync", async () => {
        // Regression for a soak finding: CS+ can withhold
        // a reply well past a caller's timeoutMs (ResumeDebugSession with no reachable
        // breakpoint). The protocol has no request id, so if the client just dropped
        // the timed-out queue entry and moved on, that late reply -- once it finally
        // arrived -- would be handed to whatever command was sent next. Observed live:
        // a follow-up SuspendDebugSession call hung for the full 180s default timeout
        // instead of getting its own reply. The fix is to treat any command timeout as
        // fatal for the whole connection.
        let sawSecondCommand: string | null = null;
        let socketRef: Socket | null = null;
        const started = await startFakeServer((line, socket) => {
            socketRef = socket;
            if (line === "GetStatus") {
                socket.write("Ready for input\n");
                return;
            }
            if (line === "SlowCommand") {
                return; // never reply -- simulate CS+ still "thinking"
            }
            sawSecondCommand = line;
            socket.write("OK\n");
        });
        server = started.server;

        client = new IsClient({ port: started.port, requestTimeoutMs: 200 });
        await client.connect(2000);
        expect(client.connected).toBe(true);

        await expect(client.send("SlowCommand", 150)).rejects.toThrow(/timed out/);

        // The connection must now be unusable rather than silently still "fine".
        expect(client.connected).toBe(false);

        // A follow-up command must fail immediately (no connection), not hang waiting
        // for a reply that could really be the stale answer to SlowCommand.
        const before = Date.now();
        await expect(client.send("NextCommand", 5000)).rejects.toThrow(IsConnectionError);
        expect(Date.now() - before).toBeLessThan(1000);

        // Even if CS+ eventually does send that late reply, there is no live socket
        // left for it to corrupt.
        socketRef?.write("stale-reply-to-SlowCommand\n");
        expect(sawSecondCommand).toBeNull();
    });

    it("still round-trips normally when CS+ replies promptly", async () => {
        const started = await startFakeServer((line, socket) => {
            if (line === "GetStatus") {
                socket.write("Ready for input\n");
                return;
            }
            socket.write(`echo:${line}\n`);
        });
        server = started.server;

        client = new IsClient({ port: started.port, requestTimeoutMs: 2000 });
        await client.connect(2000);

        const reply = await client.send("Hello,world", 2000);

        expect(reply).toBe("echo:Hello,world");
        expect(client.connected).toBe(true);
    });
});
