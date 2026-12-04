import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { CsPlusConfig } from "../../src/config/types.js";
import { SERVER_INSTRUCTIONS } from "../../src/server/instructions.js";
import { createServer } from "../../src/server/server.js";

/**
 * The server's instructions are how its safety rules reach a session opened
 * outside this repository. Two ways that silently stops working: the text names a
 * tool that was renamed or removed, or the text never makes it into `initialize`.
 */

function toolNames(): Set<string> {
    const names = new Set<string>();
    const root = join(process.cwd(), "src", "tools");
    for (const category of readdirSync(root)) {
        for (const file of readdirSync(join(root, category))) {
            const source = readFileSync(join(root, category, file), "utf-8");
            for (const m of source.matchAll(/name:\s*"(csplus_[a-z_]+)"/g)) names.add(m[1]);
        }
    }
    return names;
}

describe("server instructions", () => {
    it("name only tools that exist", () => {
        const real = toolNames();
        // csplus_flash_* is a family reference, not a tool name -- match the
        // wildcard explicitly so it can be dropped, rather than letting a
        // lookahead backtrack into "csplus_flash".
        const named = [...SERVER_INSTRUCTIONS.matchAll(/csplus_[a-z_]+\*?/g)]
            .map((m) => m[0])
            .filter((n) => !n.endsWith("*"));

        const missing = named.filter((n) => !real.has(n));
        expect(missing).toEqual([]);
    });

    it("reach a client through initialize", async () => {
        const server = await createServer({} as CsPlusConfig);
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "contract-test", version: "0" });

        await server.connect(serverSide);
        await client.connect(clientSide);

        expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
        await client.close();
    });

    /**
     * CLAUDE.md 1.2e: nothing about a customer, a board or a part ships in this
     * server. Instructions are the most visible text it ships, so check them for
     * a Renesas part number explicitly.
     */
    it("name no specific part", () => {
        expect(SERVER_INSTRUCTIONS).not.toMatch(/R5F[0-9A-Z]{5}/);
    });
});
