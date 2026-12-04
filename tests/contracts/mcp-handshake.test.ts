/**
 * Does this thing start and speak MCP at all?
 *
 * Nothing else in the suite asked. Every other test calls a handler or a parser
 * directly, so the whole surface a client actually meets -- launching
 * dist/index.js, the JSON-RPC handshake over stdio, the tool list -- was covered
 * only by having been tried by hand once. That is the first thing anybody does
 * with this package and it was the one thing not verified.
 *
 * Three failures this catches that no handler test can:
 *
 *   - a stdout write corrupting the protocol stream. CLAUDE.md 1.5 makes this a
 *     rule for good reason: one console.log anywhere in startup and the client
 *     sees malformed JSON-RPC rather than a server.
 *   - the registry finding nothing, because it scans one level of
 *     dist/tools/<category> and a moved file silently drops a tool.
 *   - the process failing to exit when its input closes, which strands a child
 *     for every client that ever disconnects.
 *
 * It speaks the protocol by hand rather than through the SDK client: the point
 * is to exercise what a foreign client sends, not to confirm the SDK agrees
 * with itself.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENTRY = join(REPO, "dist", "index.js");

/**
 * Generous against a measured 292ms for the whole exchange -- spawn, 45 tools
 * discovered, both replies, clean exit. Anything near this limit means something
 * is waiting on I/O that should not be.
 */
const HANDSHAKE_MS = 15_000;

interface RpcReply {
    id?: number;
    result?: { tools?: Array<{ name: string; description?: string }> };
    error?: { message?: string };
}

/**
 * Send each request only after the previous one has been answered, then close
 * stdin and wait for the process to leave on its own.
 *
 * Sequencing matters, and not only for realism. Writing the whole batch at once
 * -- before the handshake has completed -- made this take 13 seconds against a
 * server that does the same work in 292ms, because a request arriving ahead of
 * initialize is not something a client is supposed to do and nothing hurries it
 * along. A test that violates the protocol measures the violation.
 */
function talkToServer(requests: object[]): Promise<{
    replies: RpcReply[];
    stderr: string;
    nonJsonStdout: string[];
    exitCode: number | null;
}> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [ENTRY], {
            stdio: ["pipe", "pipe", "pipe"],
        });

        const replies: RpcReply[] = [];
        const nonJsonStdout: string[] = [];
        let stdout = "";
        let stderr = "";
        let sent = 0;

        const send = (index: number) => {
            sent = index + 1;
            child.stdin.write(`${JSON.stringify(requests[index])}\n`);
        };

        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`No clean exit within ${HANDSHAKE_MS}ms.\nstderr:\n${stderr}`));
        }, HANDSHAKE_MS);

        child.stdout.on("data", (chunk) => {
            stdout += chunk.toString();
            const lines = stdout.split("\n");
            stdout = lines.pop() ?? "";
            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    replies.push(JSON.parse(line));
                } catch {
                    /* Anything unparseable here is exactly the corruption the
                       stdout rule exists to prevent, so keep it for the assertion
                       rather than discarding it. */
                    nonJsonStdout.push(line);
                }
            }
            if (replies.length >= requests.length) child.stdin.end();
            else if (replies.length === sent) send(replies.length);
        });

        child.stderr.on("data", (chunk) => {
            stderr += chunk.toString();
        });

        child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });

        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ replies, stderr, nonJsonStdout, exitCode: code });
        });

        send(0);
    });
}

const INITIALIZE = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "handshake-test", version: "0" },
    },
};

const LIST_TOOLS = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

describe("the server a client actually meets", () => {
    it("has a build to launch", () => {
        expect(
            existsSync(ENTRY),
            `${ENTRY} is missing -- run \`npm run build\`. A build running alongside the ` +
                "suite also removes it, since its clean step deletes dist.",
        ).toBe(true);
    });

    it(
        "completes the handshake, lists its tools, and exits when stdin closes",
        async () => {
            const { replies, nonJsonStdout, exitCode, stderr } = await talkToServer([
                INITIALIZE,
                LIST_TOOLS,
            ]);

            /* Nothing but JSON-RPC may appear on stdout. A single stray write
               corrupts the stream for a real client, and it would look like the
               server was broken rather than talkative. */
            expect(nonJsonStdout, `unexpected stdout:\n${nonJsonStdout.join("\n")}`).toEqual([]);

            const initialised = replies.find((r) => r.id === 1);
            expect(initialised, `no initialize reply. stderr:\n${stderr}`).toBeDefined();
            expect(initialised?.error).toBeUndefined();

            const listed = replies.find((r) => r.id === 2);
            expect(listed?.error).toBeUndefined();
            const tools = listed?.result?.tools ?? [];

            /* The registry scans one level of dist/tools/<category>. A file moved
               a level deeper drops its tool with no error anywhere, so an empty
               or thin list is the symptom to fail on. */
            expect(tools.length).toBeGreaterThan(40);
            expect(tools.every((t) => t.name.startsWith("csplus_"))).toBe(true);
            expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);

            /* Closing stdin has to end the process. Otherwise every client that
               disconnects leaves one behind, and each holds a CS+ eventually. */
            expect(exitCode).toBe(0);
        },
        HANDSHAKE_MS,
    );

    it(
        "starts without CS+ being reachable, so a bad path is a tool error not a dead server",
        async () => {
            /* Configuration is resolved lazily. If startup ever probed for CS+,
               a machine without it installed would get a server that dies at
               launch rather than tools that explain themselves. */
            const { replies, exitCode } = await talkToServer([INITIALIZE]);
            expect(replies.find((r) => r.id === 1)?.error).toBeUndefined();
            expect(exitCode).toBe(0);
        },
        HANDSHAKE_MS,
    );
});
