import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CsPlusConfig } from "../config/types.js";
import { logger } from "../utils/logger.js";
import { resolveCsPlusCliExe } from "../utils/path-resolver.js";
import { ProcessRunner } from "../utils/process-runner.js";

/**
 * Markers delimiting the script's JSON payload inside CS+ console output.
 * CS+ interleaves its own text (project load progress, build-tool version warnings)
 * and sometimes prefixes a line with ">>>", so these are matched as substrings
 * rather than whole lines.
 */
const BEGIN = "<<<CSPLUS_JSON_BEGIN>>>";
const END = "<<<CSPLUS_JSON_END>>>";

const ASCII_MAX = 0x7f;

/**
 * Escape every non-ASCII code unit as \uXXXX, the equivalent of Python's
 * `json.dumps(ensure_ascii=True)`. Iterating code units rather than code points
 * keeps surrogate pairs as the two escapes JSON expects.
 */
function escapeNonAscii(text: string): string {
    let out = "";
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        out += code > ASCII_MAX ? `\\u${code.toString(16).padStart(4, "0")}` : text[i];
    }
    return out;
}

/**
 * Render values as a single-quoted Python literal holding ASCII-escaped JSON.
 * Backslashes are doubled so Python yields the raw \\uXXXX sequences back, which
 * json.loads then decodes -- keeping CJK paths safe whatever the code page.
 */
export function toPythonJsonLiteral(args: Record<string, unknown>): string {
    return escapeNonAscii(JSON.stringify(args)).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export interface RunScriptOptions {
    /** Absolute path to the .mtpj project file. CS+ requires one for /ps. */
    projectPath: string;
    /**
     * IronPython 2.7 statements. Must `return` a JSON-serialisable value.
     * Receives the `ARGS` dict built from `args`.
     */
    body: string;
    /** Values made available to the script as the `ARGS` dict. */
    args?: Record<string, unknown>;
    timeoutMs?: number;
    installationVersion?: string;
}

export interface ScriptOutcome<T = unknown> {
    ok: boolean;
    data?: T;
    /** IronPython traceback when the script raised. */
    error?: string;
    /** Full decoded console output, for diagnostics. */
    rawOutput: string;
    durationMs: number;
}

export class ScriptError extends Error {}

/**
 * A `.mtsp` is a subproject and cannot be opened on its own.
 *
 * CS+ rejects it at the command line with `(E0218006) Specify valid project
 * file.` before any script runs, so without this check the caller gets the
 * generic "script produced no result payload" wrapper with the real reason
 * buried in a console tail. Measured 2026-08-05 on a subproject created through
 * `project.Create(..., subProject: true)`.
 *
 * Building the main project builds its subprojects too -- the same run reported
 * `Projects: 2 succeeded` with a line for each -- so pointing every tool at the
 * main `.mtpj` is the whole answer, not a workaround.
 */
export function assertNotSubProject(projectPath: string): void {
    if (!projectPath.toLowerCase().endsWith(".mtsp")) return;
    throw new ScriptError(
        `${projectPath} is a CS+ subproject (.mtsp), which cannot be opened by itself. ` +
            "Point this at the main project's .mtpj instead: it owns the subproject, and " +
            "building it builds both.",
    );
}

/** Indent every line so the body can live inside `def __main(ARGS):`. */
function indent(body: string, spaces = 4): string {
    const pad = " ".repeat(spaces);
    return body
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => (line.trim() === "" ? "" : pad + line))
        .join("\n");
}

/**
 * Build an IronPython 2.7 script.
 *
 * Arguments travel as an ASCII-escaped JSON string and results come back the same
 * way, so CJK paths cannot corrupt the script or the payload regardless of the
 * console code page.
 */
export function buildScript(body: string, args: Record<string, unknown>): string {
    const argsLiteral = toPythonJsonLiteral(args);

    return `# CS+ MCP generated script -- IronPython 2.7. Do not edit by hand.
import json
import traceback

ARGS = json.loads('${argsLiteral}')

def __emit(payload):
    print("${BEGIN}")
    print(json.dumps(payload))
    print("${END}")

def __main(ARGS):
${indent(body)}

try:
    __data = __main(ARGS)
    __emit({"ok": True, "data": __data})
except:
    __emit({"ok": False, "error": traceback.format_exc()})
`;
}

/** Pull the JSON payload out of interleaved CS+ console output. */
export function extractPayload(stdout: string): { ok: boolean; data?: unknown; error?: string } {
    const start = stdout.indexOf(BEGIN);
    const end = stdout.indexOf(END, start + BEGIN.length);
    if (start === -1 || end === -1) {
        throw new ScriptError(
            "Script produced no result payload. CS+ may have rejected the script " +
                "(syntax error) or failed to load the project.\n" +
                `--- console tail ---\n${stdout.slice(-2000)}`,
        );
    }
    const raw = stdout.slice(start + BEGIN.length, end).trim();
    try {
        return JSON.parse(raw) as { ok: boolean; data?: unknown; error?: string };
    } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new ScriptError(
            `Result payload was not valid JSON: ${detail}\n--- payload ---\n${raw.slice(0, 2000)}`,
        );
    }
}

/**
 * Run an IronPython script inside CS+ headlessly.
 *
 * Uses `CubeSuite+.exe /ps <script> <project>`, which loads the project, runs the
 * script with no main window, then exits. Note that CS+ returns exit code 0 even
 * on failure, so success is determined solely from the emitted payload.
 */
export class ScriptRunner {
    private config: CsPlusConfig;
    private processRunner = new ProcessRunner();

    constructor(config: CsPlusConfig) {
        this.config = config;
    }

    async run<T = unknown>(options: RunScriptOptions): Promise<ScriptOutcome<T>> {
        const { projectPath, body, args = {}, installationVersion } = options;
        const timeoutMs = options.timeoutMs ?? this.config.timeouts.scriptMs;

        if (!existsSync(projectPath)) {
            throw new ScriptError(`Project file not found: ${projectPath}`);
        }
        assertNotSubProject(projectPath);

        const exe = resolveCsPlusCliExe(this.config, installationVersion);
        const dir = await mkdtemp(join(tmpdir(), "csplus-mcp-"));
        const scriptPath = join(dir, `${randomUUID()}.py`);

        try {
            await writeFile(scriptPath, buildScript(body, args), "utf-8");
            logger.debug("Running CS+ script", { exe, scriptPath, projectPath });

            const result = await this.processRunner.run(exe, ["/ps", scriptPath, projectPath], {
                timeoutMs,
                codepage: this.config.consoleCodepage,
            });

            if (result.timedOut) {
                throw new ScriptError(
                    `CS+ script timed out after ${timeoutMs}ms. ` +
                        "A stale CubeSuite+.exe process may still hold the project.",
                );
            }

            const payload = extractPayload(result.stdout);
            return {
                ok: payload.ok,
                data: payload.data as T | undefined,
                error: payload.error,
                rawOutput: result.stdout,
                durationMs: result.durationMs,
            };
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => {
                /* temp cleanup is best-effort */
            });
        }
    }
}
