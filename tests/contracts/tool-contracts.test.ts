import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config.js";
import type { CsPlusConfig } from "../../src/config/types.js";
import type { ToolHandler } from "../../src/server/tool-interface.js";
import * as explainError from "../../src/tools/analysis/csplus-explain-error.js";
import * as mapAnalysis from "../../src/tools/analysis/csplus-map-analysis.js";
import * as buildTool from "../../src/tools/build/csplus-build.js";
import * as checkSyntax from "../../src/tools/build/csplus-check-syntax.js";
import * as cleanTool from "../../src/tools/build/csplus-clean.js";
import * as exportCompileCommands from "../../src/tools/build/csplus-export-compile-commands.js";
import * as getBuildOptions from "../../src/tools/build/csplus-get-build-options.js";
import * as checkGeneratedCode from "../../src/tools/codegen/csplus-check-generated-code.js";
import * as changeBuildMode from "../../src/tools/config/csplus-change-build-mode.js";
import * as getBuildSettings from "../../src/tools/config/csplus-get-build-settings.js";
import * as modifyBuildSettings from "../../src/tools/config/csplus-modify-build-settings.js";
import * as breakpoint from "../../src/tools/debug/csplus-breakpoint.js";
import * as debugControl from "../../src/tools/debug/csplus-debug-control.js";
import * as debugStart from "../../src/tools/debug/csplus-debug-start.js";
import * as debugStatus from "../../src/tools/debug/csplus-debug-status.js";
import * as evaluateExpression from "../../src/tools/debug/csplus-evaluate-expression.js";
import * as readMemory from "../../src/tools/debug/csplus-read-memory.js";
import * as readRegister from "../../src/tools/debug/csplus-read-register.js";
import * as timerMeasure from "../../src/tools/debug/csplus-timer-measure.js";
import * as writeMemory from "../../src/tools/debug/csplus-write-memory.js";
import * as projectInfo from "../../src/tools/project/csplus-project-info.js";

/**
 * Contract tests for the MCP surface: every case here must fail before CS+ (or
 * even a CS+ *path lookup*) is ever touched. A test that takes anywhere near as
 * long as a real CS+ launch (5-8s per CLAUDE.md) is itself evidence something
 * regressed, hence the tight per-test timeouts below.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, "..", "..", "fixtures");

/** Deliberately absent: no such directory is ever created by the test suite. */
const MISSING_PROJECT = join(__dirname, "__does-not-exist__", "project.mtpj");

/**
 * A real .mtpj, asked about a build mode whose output folder cannot exist.
 *
 * This used to point at fixtures/codegen-probe, which happened to have no
 * DefaultBuild/ -- but DefaultBuild/ is gitignored, so one real build against
 * that fixture would have broken this test with no visible cause. Naming a
 * build mode nobody will ever create makes the precondition explicit instead
 * of accidental.
 */
const REAL_PROJECT = join(
    FIXTURES_DIR,
    "sample-project",
    "RL78_G13_Tutorial_Basic_Operation_CC.mtpj",
);
const NO_SUCH_BUILD_MODE = "__no-such-build-mode__";

const FAST_MS = 5_000;

const config: CsPlusConfig = loadConfig();

function textOf(result: CallToolResult): string {
    const first = result.content[0];
    return first && first.type === "text" ? first.text : "";
}

describe("projectPath that does not exist fails fast, without starting CS+", () => {
    const cases: Array<{ name: string; handler: ToolHandler; args: Record<string, unknown> }> = [
        {
            name: "csplus_project_info",
            handler: projectInfo.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
        {
            name: "csplus_build",
            handler: buildTool.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
        {
            name: "csplus_clean",
            handler: cleanTool.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
        {
            name: "csplus_get_build_options",
            handler: getBuildOptions.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
        {
            name: "csplus_export_compile_commands",
            handler: exportCompileCommands.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
        {
            name: "csplus_check_syntax",
            handler: checkSyntax.createHandler(config),
            args: { projectPath: MISSING_PROJECT, files: ["main.c"] },
        },
        {
            name: "csplus_get_build_settings",
            handler: getBuildSettings.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
        {
            name: "csplus_modify_build_settings",
            handler: modifyBuildSettings.createHandler(config),
            args: { projectPath: MISSING_PROJECT, addDefines: ["FOO"] },
        },
        {
            name: "csplus_change_build_mode",
            handler: changeBuildMode.createHandler(config),
            args: { projectPath: MISSING_PROJECT, buildMode: "Release" },
        },
        {
            name: "csplus_debug_start",
            handler: debugStart.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
        {
            name: "csplus_check_generated_code",
            handler: checkGeneratedCode.createHandler(config),
            args: { projectPath: MISSING_PROJECT },
        },
    ];

    for (const { name, handler, args } of cases) {
        it(
            `${name} reports the missing project instead of launching CS+`,
            async () => {
                const result = await handler(args);
                expect(result.isError).toBe(true);
                expect(textOf(result).toLowerCase()).toContain("not found");
            },
            FAST_MS,
        );
    }
});

describe("debug tools with no active session fail cleanly, without starting CS+", () => {
    // requireClient()/requireSession() throw synchronously before any socket or
    // process I/O, so every one of these must reject in well under a second.
    const NO_SESSION_MSG = /csplus_debug_start/i;

    const cases: Array<{ name: string; handler: ToolHandler; args: Record<string, unknown> }> = [
        {
            name: "csplus_debug_control",
            handler: debugControl.createHandler(config),
            args: { action: "pause" },
        },
        {
            name: "csplus_read_memory",
            handler: readMemory.createHandler(config),
            args: { address: "0x1000", length: 16 },
        },
        {
            name: "csplus_read_register",
            handler: readRegister.createHandler(config),
            args: {},
        },
        {
            name: "csplus_breakpoint",
            handler: breakpoint.createHandler(config),
            args: { action: "list" },
        },
        {
            name: "csplus_evaluate_expression",
            handler: evaluateExpression.createHandler(config),
            args: { expression: "counter" },
        },
        {
            name: "csplus_timer_measure",
            handler: timerMeasure.createHandler(config),
            args: {},
        },
    ];

    for (const { name, handler, args } of cases) {
        it(
            `${name} points at csplus_debug_start instead of throwing`,
            async () => {
                const result = await handler(args);
                expect(result.isError).toBe(true);
                expect(textOf(result)).toMatch(NO_SESSION_MSG);
            },
            FAST_MS,
        );
    }

    it(
        "csplus_debug_status reports no session without erroring or starting CS+",
        async () => {
            const result = await debugStatus.createHandler(config)({});
            expect(result.isError).toBeUndefined();
            const body = JSON.parse(textOf(result));
            expect(body.sessionId).toBeNull();
            expect(body.daemonRunning).toBe(false);
        },
        FAST_MS,
    );
});

describe("csplus_explain_error", () => {
    it(
        "refuses when neither codes nor text are given",
        async () => {
            const result = await explainError.createHandler(config)({});
            expect(result.isError).toBe(true);
            expect(textOf(result)).toMatch(/no message code given/i);
        },
        FAST_MS,
    );
});

describe("csplus_write_memory validates hex data before it ever reaches CS+", () => {
    const handler = writeMemory.createHandler(config);

    it(
        "rejects data with no hex digits at all",
        async () => {
            // Every character here falls outside 0-9a-f, so nothing survives the
            // hex filter -- this must be caught before resolveAddress/session touch.
            const result = await handler({ address: "0x1000", data: "zzzz" });
            expect(result.isError).toBe(true);
            expect(textOf(result)).toMatch(/no hex data given/i);
        },
        FAST_MS,
    );

    it(
        "rejects an odd number of hex digits",
        async () => {
            const result = await handler({ address: "0x1000", data: "ABC" });
            expect(result.isError).toBe(true);
            expect(textOf(result)).toMatch(/whole bytes/i);
        },
        FAST_MS,
    );
});

describe("csplus_map_analysis", () => {
    it(
        "reports missing build output from the filesystem alone, without CS+",
        async () => {
            const result = await mapAnalysis.createHandler(config)({
                projectPath: REAL_PROJECT,
                buildMode: NO_SUCH_BUILD_MODE,
            });
            expect(result.isError).toBe(true);
            expect(textOf(result)).toMatch(/no \.map file found/i);
        },
        FAST_MS,
    );
});

describe("tool discovery", () => {
    /**
     * discoverTools() resolves its scan directory from its own compiled module's
     * location, so it only finds anything when pointed at the dist build (see
     * CLAUDE.md 4: "npm run build" before any test using the registry). Importing
     * the src copy here would scan src/tools for *.js and find nothing.
     *
     * Running it in-process is not an option either: Vitest executes test files
     * inside vite-node's own module graph (a vm context), which intercepts every
     * dynamic import() -- @vite-ignore included -- so tool-registry.js would see
     * a virtualised import.meta.url instead of its real on-disk location. A
     * plain `node` subprocess, exactly how the server actually runs, sidesteps
     * that entirely.
     */
    interface DiscoveryReport {
        names: string[];
        registered: Array<{ name: string; description: string }>;
    }

    function runDiscoveryInSubprocess(): DiscoveryReport {
        const toolRegistryUrl = new URL("../../dist/server/tool-registry.js", import.meta.url).href;
        const configUrl = new URL("../../dist/config/config.js", import.meta.url).href;

        /**
         * Say so plainly when the build simply is not there.
         *
         * Otherwise this is the one test in the suite that can fail for a reason
         * having nothing to do with the code, and it announces itself as
         * "Discovery subprocess failed (status 1)" -- which cost thirteen clean
         * re-runs before the cause turned out to be `npm run build` racing the
         * test, its clean step having removed dist while the suite was reading
         * it.
         */
        const registryPath = fileURLToPath(
            new URL("../../dist/server/tool-registry.js", import.meta.url),
        );
        if (!existsSync(registryPath)) {
            throw new Error(
                `No build to discover tools from: ${registryPath} is missing.\n` +
                    "Run `npm run build` first. If the suite was passing a moment ago, a build " +
                    "was probably running alongside it -- its clean step deletes dist.",
            );
        }
        const driver = [
            `const { ToolRegistry } = await import(${JSON.stringify(toolRegistryUrl)});`,
            `const { loadConfig } = await import(${JSON.stringify(configUrl)});`,
            "const registry = new ToolRegistry();",
            "await registry.discoverTools();",
            "const registered = [];",
            "const fakeServer = { registerTool(name, meta) { registered.push({ name, description: meta.description }); } };",
            "registry.registerAll(fakeServer, loadConfig());",
            "process.stdout.write(JSON.stringify({ names: registry.getToolNames(), registered }));",
        ].join("\n");

        const result = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
            encoding: "utf-8",
            timeout: FAST_MS,
        });

        if (result.status !== 0 || result.error) {
            throw new Error(
                `Discovery subprocess failed (status ${result.status}):\n` +
                    `${result.stdout}\n${result.stderr}`,
            );
        }
        return JSON.parse(result.stdout) as DiscoveryReport;
    }

    function distToolFiles(): string[] {
        const toolsDir = fileURLToPath(new URL("../../dist/tools", import.meta.url));
        const files: string[] = [];
        for (const category of readdirSync(toolsDir, { withFileTypes: true })) {
            if (!category.isDirectory()) continue;
            const categoryDir = join(toolsDir, category.name);
            for (const f of readdirSync(categoryDir)) {
                if (f.endsWith(".js") && !f.endsWith(".test.js")) files.push(join(categoryDir, f));
            }
        }
        return files;
    }

    it(
        "finds every tool file under dist/tools, with unique csplus_-prefixed names, " +
            "each described in at least 40 characters",
        () => {
            const { names, registered } = runDiscoveryInSubprocess();
            const expectedCount = distToolFiles().length;

            expect(expectedCount).toBeGreaterThan(0);
            expect(names.length).toBe(expectedCount);
            expect(new Set(names).size).toBe(names.length);
            for (const name of names) {
                expect(name).toMatch(/^csplus_/);
            }

            expect(registered.length).toBe(names.length);
            for (const { name, description } of registered) {
                expect(
                    description.length,
                    `${name} description is too short`,
                ).toBeGreaterThanOrEqual(40);
            }
        },
        FAST_MS,
    );
});
