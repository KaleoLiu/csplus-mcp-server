import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configSchema } from "./config-schema.js";
import { getDefaultConfig } from "./default-config.js";
import type { CsPlusConfig } from "./types.js";

export function loadConfig(): CsPlusConfig {
    const defaults = getDefaultConfig();

    const configLocations = [
        process.env.CSPLUS_MCP_CONFIG,
        join(process.cwd(), "csplus-mcp-server.config.json"),
    ].filter((loc): loc is string => typeof loc === "string");

    let fileConfig: Record<string, unknown> = {};
    for (const loc of configLocations) {
        if (existsSync(loc)) {
            try {
                fileConfig = JSON.parse(readFileSync(loc, "utf-8")) as Record<string, unknown>;
                break;
            } catch {
                // skip invalid config file
            }
        }
    }

    const merged: Record<string, unknown> = { ...defaults, ...fileConfig };

    if (process.env.CSPLUS_PATH) {
        merged.installations = [{ version: "env", basePath: process.env.CSPLUS_PATH }];
        merged.defaultInstallation = "env";
    }
    if (process.env.CSPLUS_CONSOLE_CODEPAGE) {
        const cp = Number(process.env.CSPLUS_CONSOLE_CODEPAGE);
        if (Number.isInteger(cp) && cp > 0) merged.consoleCodepage = cp;
    }

    return configSchema.parse(merged) as CsPlusConfig;
}
