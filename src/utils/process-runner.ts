import { type SpawnOptions, spawn } from "node:child_process";
import iconv from "iconv-lite";
import { logger } from "./logger.js";

export interface ProcessResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    durationMs: number;
}

export interface RunOptions {
    timeoutMs?: number;
    cwd?: string;
    env?: Record<string, string>;
    /**
     * Windows code page used to decode child stdout/stderr.
     * CS+ and the CC-RL toolchain write in the OEM console code page, never UTF-8.
     * Omit to decode as UTF-8.
     */
    codepage?: number;
}

/**
 * Decode a console byte stream. Falls back to UTF-8 when the code page is unknown
 * to iconv-lite, so an unusual locale degrades instead of throwing.
 */
export function decodeConsole(buf: Buffer, codepage?: number): string {
    if (!codepage) return buf.toString("utf-8");
    const enc = `cp${codepage}`;
    if (!iconv.encodingExists(enc)) {
        logger.warn("Unknown console codepage, falling back to utf-8", { codepage });
        return buf.toString("utf-8");
    }
    return iconv.decode(buf, enc);
}

export class ProcessRunner {
    async run(command: string, args: string[], options: RunOptions = {}): Promise<ProcessResult> {
        const { timeoutMs = 60_000, cwd, env, codepage } = options;

        return new Promise<ProcessResult>((resolve, reject) => {
            const startTime = Date.now();
            let timedOut = false;
            // Collect raw bytes: decoding per-chunk would split multi-byte characters.
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];

            const spawnOptions: SpawnOptions = {
                cwd,
                env: env ? { ...process.env, ...env } : process.env,
                windowsHide: true,
            };

            const child = spawn(command, args, spawnOptions);

            const timer = setTimeout(() => {
                timedOut = true;
                child.kill("SIGTERM");
                setTimeout(() => child.kill("SIGKILL"), 5000);
            }, timeoutMs);

            child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
            child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

            child.on("close", (exitCode) => {
                clearTimeout(timer);
                const result: ProcessResult = {
                    exitCode,
                    stdout: decodeConsole(Buffer.concat(stdoutChunks), codepage),
                    stderr: decodeConsole(Buffer.concat(stderrChunks), codepage),
                    timedOut,
                    durationMs: Date.now() - startTime,
                };
                logger.debug("Process completed", {
                    command,
                    exitCode,
                    timedOut,
                    durationMs: result.durationMs,
                });
                resolve(result);
            });

            child.on("error", (err) => {
                clearTimeout(timer);
                reject(err);
            });
        });
    }
}
