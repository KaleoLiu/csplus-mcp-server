import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CsPlusConfig } from "../config/types.js";
import { logger } from "../utils/logger.js";
import { runWithRequestContext } from "./request-context.js";
import type { ToolModule } from "./tool-interface.js";

/** How often a long call tells a client that asked for progress it is still alive. */
export const PROGRESS_HEARTBEAT_MS = 5_000;

const __dirname = dirname(fileURLToPath(import.meta.url));

export class ToolRegistry {
    private tools: Map<string, ToolModule> = new Map();

    async discoverTools(): Promise<void> {
        const toolsDir = join(__dirname, "..", "tools");
        let categories: string[];

        try {
            const entries = await readdir(toolsDir, { withFileTypes: true });
            categories = entries.filter((e) => e.isDirectory()).map((e) => e.name);
        } catch {
            logger.warn("Tools directory not found");
            return;
        }

        for (const category of categories) {
            const categoryDir = join(toolsDir, category);
            let files: string[];

            try {
                const entries = await readdir(categoryDir);
                files = entries.filter((f) => f.endsWith(".js") && !f.endsWith(".test.js"));
            } catch {
                continue;
            }

            for (const file of files) {
                const modulePath = join(categoryDir, file);
                try {
                    const mod = (await import(
                        `file://${modulePath.replace(/\\/g, "/")}`
                    )) as Partial<ToolModule>;

                    if (mod.definition && mod.createHandler) {
                        this.tools.set(mod.definition.name, mod as ToolModule);
                        logger.debug(`Discovered tool: ${mod.definition.name} [${category}]`);
                    }
                } catch (err) {
                    logger.error(`Failed to load tool: ${modulePath}`, err);
                }
            }
        }

        logger.info(`Discovered ${this.tools.size} tools`);
    }

    registerAll(server: McpServer, config: CsPlusConfig): void {
        for (const [name, mod] of this.tools) {
            const handler = mod.createHandler(config);
            server.registerTool(
                name,
                {
                    description: mod.definition.description,
                    inputSchema: mod.definition.inputSchema,
                    annotations: mod.definition.annotations,
                },
                async (args, extra) => {
                    const token = extra._meta?.progressToken;
                    if (token === undefined) {
                        return runWithRequestContext({ signal: extra.signal }, () =>
                            handler(args as Record<string, unknown>),
                        );
                    }
                    // Progress must strictly increase, so every report -- a
                    // heartbeat or a tool's own -- takes the next step.
                    let step = 0;
                    const startedAt = Date.now();
                    const progress = (message: string, _p?: number, total?: number) => {
                        step++;
                        extra
                            .sendNotification({
                                method: "notifications/progress",
                                params: {
                                    progressToken: token,
                                    progress: step,
                                    ...(total !== undefined ? { total } : {}),
                                    message,
                                },
                            })
                            .catch(() => undefined);
                    };
                    const heartbeat = setInterval(() => {
                        progress(
                            `${name}: still working (${Math.round((Date.now() - startedAt) / 1000)} s)`,
                        );
                    }, PROGRESS_HEARTBEAT_MS);
                    try {
                        return await runWithRequestContext({ signal: extra.signal, progress }, () =>
                            handler(args as Record<string, unknown>),
                        );
                    } finally {
                        clearInterval(heartbeat);
                    }
                },
            );
            logger.debug(`Registered tool: ${name}`);
        }

        logger.info(`Registered ${this.tools.size} tools with MCP server`);
    }

    getToolCount(): number {
        return this.tools.size;
    }

    getToolNames(): string[] {
        return [...this.tools.keys()];
    }
}
