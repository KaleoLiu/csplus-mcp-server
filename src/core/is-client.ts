import { Socket } from "node:net";
import { logger } from "../utils/logger.js";

/**
 * Client for the CS+ "external communications" socket.
 *
 * CS+ opens this listener only after a script inside it calls `server.Start()`;
 * see daemon.ts. The protocol is line based and strictly request/response:
 * one command per line, one reply per line, no interleaving. Requests are
 * therefore queued rather than pipelined.
 *
 * Reference implementation shipped by Renesas (readable Python):
 * Plugins\\PythonConsole\\integration_service\\isserver\\csplus_socket.py
 */

export const DEFAULT_IS_PORT = 61246;

/** CS+ signals command failure in the reply text, not by closing the socket. */
const FAILURE_MARKER = "Failed";

export class IsProtocolError extends Error {}
export class IsConnectionError extends Error {}

/** Values cross the wire as hex without an 0x prefix. */
export function toHex(value: number): string {
    return Math.trunc(value).toString(16);
}

/**
 * CS+ parses booleans the way Python's str() writes them, capitalised. Sending
 * JavaScript's "true"/"false" is silently taken as false, which makes commands
 * like ResumeDebugSession return immediately instead of waiting for a break.
 */
export function pyBool(value: boolean): string {
    return value ? "True" : "False";
}

export function fromHex(text: string): number {
    const n = Number.parseInt(text.trim(), 16);
    if (Number.isNaN(n)) throw new IsProtocolError(`Expected a hex value, got: "${text}"`);
    return n;
}

/** CS+ escapes these when embedding text in a reply. */
export function unescapeValue(value: string): string {
    return value
        .replace(/&quot;/g, '"')
        .replace(/&#13;/g, "\r")
        .replace(/&#10;/g, "\n")
        .replace(/&amp;/g, "&");
}

/** Replies that carry a list use the form `"item1""item2"`. */
export function parseListReply(reply: string): string[] {
    return [...reply.matchAll(/"([^"]*)"/g)].map((m) => unescapeValue(m[1]));
}

/** Replies that carry a map use the form `"k1":"v1""k2":"v2"`. */
export function parseMapReply(reply: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of reply.matchAll(/"([^"]*)":"([^"]*)"/g)) {
        out[unescapeValue(m[1])] = unescapeValue(m[2]);
    }
    return out;
}

interface Pending {
    resolve: (value: string) => void;
    reject: (err: Error) => void;
    command: string;
    timer: NodeJS.Timeout;
    /** Set once a "Failed" line arrives, while extra detail lines are collected. */
    failure?: { lines: string[]; timer: NodeJS.Timeout };
}

/**
 * A failed command answers with the "Failed" line and then, a moment later, one or
 * more explanatory lines, e.g.
 *   Failed: E1710124 Please connect to the debug tool before downloading.
 *   [direct cause] Already disconnected.(C0602001)
 * Rejection is held back this long so the cause is not lost.
 */
const FAILURE_DETAIL_WINDOW_MS = 250;

export interface IsClientOptions {
    port?: number;
    host?: string;
    requestTimeoutMs?: number;
}

export class IsClient {
    private socket: Socket | null = null;
    private buffer = "";
    private queue: Pending[] = [];
    /** Serialises outgoing commands; see send(). */
    private chain: Promise<unknown> = Promise.resolve();
    private readonly port: number;
    private readonly host: string;
    private readonly requestTimeoutMs: number;

    constructor(options: IsClientOptions = {}) {
        this.port = options.port ?? DEFAULT_IS_PORT;
        this.host = options.host ?? "127.0.0.1";
        this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    }

    get connected(): boolean {
        return this.socket !== null;
    }

    async connect(timeoutMs = 10_000): Promise<void> {
        if (this.socket) return;

        await new Promise<void>((resolve, reject) => {
            const socket = new Socket();
            const timer = setTimeout(() => {
                socket.destroy();
                reject(
                    new IsConnectionError(
                        `Timed out connecting to CS+ on ${this.host}:${this.port}.`,
                    ),
                );
            }, timeoutMs);

            socket.once("error", (err) => {
                clearTimeout(timer);
                socket.destroy();
                reject(
                    new IsConnectionError(
                        `Could not connect to CS+ on ${this.host}:${this.port}: ${err.message}. ` +
                            "The daemon must be started first (it calls server.Start() inside CS+).",
                    ),
                );
            });

            socket.connect(this.port, this.host, () => {
                clearTimeout(timer);
                socket.setNoDelay(true);
                socket.removeAllListeners("error");
                this.attach(socket);
                resolve();
            });
        });

        // The handshake CS+ expects before it will accept commands.
        const status = await this.send("GetStatus");
        if (!status.startsWith("Ready for input")) {
            this.close();
            throw new IsConnectionError(`CS+ is not ready for input (replied: "${status}").`);
        }
    }

    private attach(socket: Socket): void {
        this.socket = socket;
        socket.setEncoding("utf-8");

        socket.on("data", (chunk: string) => {
            this.buffer += chunk;
            let index = this.buffer.indexOf("\n");
            while (index !== -1) {
                const line = this.buffer.slice(0, index);
                this.buffer = this.buffer.slice(index + 1);
                this.settle(line);
                index = this.buffer.indexOf("\n");
            }
        });

        socket.on("close", () => this.failAll(new IsConnectionError("CS+ closed the connection.")));
        socket.on("error", (err) => this.failAll(new IsConnectionError(err.message)));
    }

    private settle(line: string): void {
        const head = this.queue[0];

        // A command already known to have failed keeps collecting its detail lines.
        if (head?.failure) {
            head.failure.lines.push(line);
            return;
        }

        if (!head) {
            logger.warn("Unsolicited reply from CS+", { line });
            return;
        }

        this.queue.shift();
        clearTimeout(head.timer);

        if (!line.includes(FAILURE_MARKER)) {
            head.resolve(line);
            return;
        }

        // Hold the rejection open briefly so the cause lines can be attached.
        const detail: string[] = [];
        const pendingFailure = { lines: detail, timer: setTimeout(() => {}, 0) };
        head.failure = pendingFailure;
        this.queue.unshift(head);

        clearTimeout(pendingFailure.timer);
        pendingFailure.timer = setTimeout(() => {
            const index = this.queue.indexOf(head);
            if (index !== -1) this.queue.splice(index, 1);
            head.failure = undefined;
            const full = [line, ...detail].join("\n");
            head.reject(new IsProtocolError(`"${head.command}" failed. CS+ replied:\n${full}`));
        }, FAILURE_DETAIL_WINDOW_MS);
    }

    private failAll(err: Error): void {
        this.socket = null;
        const queued = this.queue;
        this.queue = [];
        for (const p of queued) {
            clearTimeout(p.timer);
            if (p.failure) clearTimeout(p.failure.timer);
            p.reject(err);
        }
    }

    /**
     * Send one command and await its reply.
     *
     * Commands are issued strictly one at a time. The protocol has no request ids,
     * so replies are matched by order; overlapping commands would also let a later
     * reply be mistaken for an earlier failure's detail lines.
     */
    send(command: string, timeoutMs?: number): Promise<string> {
        const run = () => this.write(command, timeoutMs);
        const result = this.chain.then(run, run);
        // Keep the chain alive after a rejection so later commands still run.
        this.chain = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    private write(command: string, timeoutMs?: number): Promise<string> {
        const socket = this.socket;
        if (!socket) {
            return Promise.reject(new IsConnectionError("Not connected to CS+."));
        }

        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                // A local timeout does not mean CS+ gave up too: e.g. ResumeDebugSession
                // on a target with no reachable breakpoint has been observed to withhold
                // its reply well past a caller-supplied timeoutMs while it keeps waiting
                // internally. The protocol has no request
                // id, so if we just abandoned this one queue entry and kept going, that
                // late reply would eventually arrive and settle() would hand it to
                // whatever command was sent *next* -- silently mismatching every reply
                // after it. There is no way to tell "CS+ gave up" from "CS+ is still
                // going to answer" from here, so a timeout is treated as fatal for the
                // whole connection: everything queued is failed and the socket is torn
                // down, forcing a reconnect (csplus_debug_stop then csplus_debug_start)
                // instead of silently running out of sync.
                this.failAll(
                    new IsProtocolError(
                        `"${command}" timed out after ${timeoutMs ?? this.requestTimeoutMs}ms. CS+ may ` +
                            "still reply to it later; since the protocol has no request id, that reply " +
                            "would otherwise be mistaken for the answer to whatever is sent next. The " +
                            "connection has been closed rather than risk that -- reconnect and retry.",
                    ),
                );
                socket.destroy();
            }, timeoutMs ?? this.requestTimeoutMs);

            this.queue.push({ resolve, reject, command, timer });
            logger.debug("IS ->", { command });
            socket.write(`${command}\n`);
        });
    }

    /** Join a command and its parameters the way CS+ expects. */
    sendCommand(leader: string, ...params: Array<string | number>): Promise<string> {
        return this.send([leader, ...params.map(String)].join(","));
    }

    /** Politely disconnect, leaving CS+ running. */
    async disconnect(): Promise<void> {
        if (!this.socket) return;
        try {
            await this.send("Disconnect", 5_000);
        } catch {
            // The socket may already be gone; closing below is enough.
        }
        this.close();
    }

    /** Ask CS+ itself to exit. */
    async terminateCsPlus(): Promise<void> {
        if (!this.socket) return;
        try {
            await this.send("Terminatecsplus", 15_000);
        } catch {
            // CS+ often drops the connection as it exits.
        }
        this.close();
    }

    close(): void {
        const socket = this.socket;
        this.socket = null;
        this.failAll(new IsConnectionError("Connection closed."));
        socket?.destroy();
    }
}
