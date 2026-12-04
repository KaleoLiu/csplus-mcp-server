import { statSync } from "node:fs";
import type { CsPlusConfig } from "../config/types.js";
import { logger } from "../utils/logger.js";
import { type BolResult, parseBolOutput } from "./bol-parser.js";
import { CsCli } from "./cs-cli.js";

/**
 * Caches `/bol` results per project.
 *
 * Asking CS+ for the build option list costs 5-8 seconds because it starts the IDE
 * and loads the project. Syntax checking is only worth doing if it is fast, so the
 * options are fetched once and reused until the .mtpj changes.
 */
export class BuildOptionsCache {
    private config: CsPlusConfig;
    private cli: CsCli;
    private entries = new Map<string, { mtimeMs: number; result: BolResult }>();

    constructor(config: CsPlusConfig) {
        this.config = config;
        this.cli = new CsCli(config);
    }

    async get(projectPath: string, installationVersion?: string): Promise<BolResult> {
        let mtimeMs: number;
        try {
            mtimeMs = statSync(projectPath).mtimeMs;
        } catch {
            mtimeMs = 0;
        }

        const cached = this.entries.get(projectPath);
        if (cached && cached.mtimeMs === mtimeMs) {
            logger.debug("Build options cache hit", { projectPath });
            return cached.result;
        }

        const run = await this.cli.run({
            projectPath,
            action: "build-option-list",
            installationVersion,
            timeoutMs: this.config.timeouts.buildMs,
        });
        const result = parseBolOutput(run.stdout);
        this.entries.set(projectPath, { mtimeMs, result });
        logger.debug("Build options cached", { projectPath, steps: result.steps.length });
        return result;
    }

    invalidate(projectPath: string): void {
        this.entries.delete(projectPath);
    }
}
