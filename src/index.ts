#!/usr/bin/env node

import { loadConfig } from "./config/config.js";
import type { CsPlusConfig } from "./config/types.js";
import { getDaemon } from "./core/daemon.js";
import { startStdioServer } from "./server/server.js";
import { logger } from "./utils/logger.js";

/**
 * Shut the CS+ daemon down when this process ends.
 *
 * The daemon is a child CubeSuite+.exe holding the project file and the emulator.
 * If it outlives us nothing else can build, flash or debug that project until the
 * user finds and kills it, so termination is handled explicitly rather than left
 * to process teardown.
 */
function installShutdownHandlers(config: CsPlusConfig): void {
    let shuttingDown = false;

    const shutdown = async (reason: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info("Shutting down", { reason });
        try {
            await getDaemon(config).stop();
        } catch (err) {
            logger.warn("CS+ daemon did not stop cleanly", { err });
        }
        process.exit(0);
    };

    // On Windows these are courtesy handlers, not the real mechanism: a parent
    // killing this process uses TerminateProcess, which runs no handler at all.
    // Measured 2026-08-05 with a debug session open -- SIGTERM and SIGKILL both
    // exited without "Shutting down" ever being logged, and CubeSuite+.exe was
    // gone within a second regardless. Do not put anything here that only
    // matters on a hard kill.
    //
    // What reaps CS+ is libuv, and it does so under any parent, not just one MCP
    // client. Settled 2026-10-29: libuv's src/win/process.c assigns every child
    // spawned WITHOUT `detached` to a global job object created with
    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE -- its own comment: "assign to the global
    // job object so windows will kill it when the parent process dies". Measured
    // the same day: a Node process that opened a Simulator session and exited
    // without stopping it took CubeSuite+.exe with it within two seconds.
    //
    // (This comment once said Node puts the child in no job object. It does; the
    // earlier explanation, "Windows tears the child down with the job", was right.)
    //
    // Two consequences. Orphans are rare: they need job assignment to fail, which
    // libuv tolerates for ERROR_ACCESS_DENIED -- daemon.ts's quitOrphanDaemons is
    // for that case. And the reap is TerminateJobObject, a HARD kill: if this
    // process dies any way other than the stdin-close path below, CS+ dies without
    // disconnecting the debug tool, which on an E2 Lite means a physical replug
    // (CLAUDE.md 0). Nothing here can prevent that; the clean path is the only one.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.on(signal, () => void shutdown(signal));
    }
    // This is the path that actually runs: an MCP client closing the pipe.
    // Measured: "Shutting down {reason: stdin closed}" -> "CS+ daemon exited"
    // -> exit code 0, with no stray process left.
    process.stdin.on("close", () => void shutdown("stdin closed"));
}

async function main(): Promise<void> {
    try {
        const config = loadConfig();
        logger.setLevel(config.logLevel);
        logger.info("CS+ MCP Server starting", {
            installations: config.installations.length,
            defaultInstallation: config.defaultInstallation,
            ccrlBin: config.toolchainPaths.ccrlBin,
            rfpCli: config.toolchainPaths.rfpCli,
            consoleCodepage: config.consoleCodepage,
        });

        if (config.installations.length === 0) {
            logger.warn(
                "No CS+ for CC installation was found. Set CSPLUS_PATH to the CC folder, " +
                    "or create csplus-mcp-server.config.json. Tools will fail until then.",
            );
        }

        installShutdownHandlers(config);
        await startStdioServer(config);
    } catch (err) {
        logger.error("Fatal error", err);
        process.exit(1);
    }
}

main();
