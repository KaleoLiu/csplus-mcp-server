import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CsPlusConfig } from "../config/types.js";
import { logger } from "../utils/logger.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { ToolRegistry } from "./tool-registry.js";

export async function createServer(config: CsPlusConfig): Promise<McpServer> {
    const server = new McpServer(
        {
            name: "csplus-mcp-server",
            version: "0.1.0",
        },
        {
            capabilities: {
                logging: {},
            },
            // The hardware-safety rules, carried by the server itself rather than
            // only by this repository's CLAUDE.md -- see instructions.ts.
            instructions: SERVER_INSTRUCTIONS,
        },
    );

    const registry = new ToolRegistry();
    await registry.discoverTools();
    registry.registerAll(server, config);

    logger.info("MCP server created", {
        tools: registry.getToolCount(),
        toolNames: registry.getToolNames(),
    });

    return server;
}

export async function startStdioServer(config: CsPlusConfig): Promise<void> {
    const server = await createServer(config);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    logger.info("MCP server connected via stdio");
}
