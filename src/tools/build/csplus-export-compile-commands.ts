import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { parseBolOutput, toCompileCommands } from "../../core/bol-parser.js";
import { CsCli } from "../../core/cs-cli.js";
import {
    errorResult,
    successResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_export_compile_commands",
    description:
        "Generate compile_commands.json for a CS+ project so editors and language servers " +
        "(clangd) can resolve includes and macros. Derived from the exact CC-RL invocations " +
        "CS+ reports, not guessed from the project XML.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        outputPath: z
            .string()
            .optional()
            .describe(
                "Where to write the file. Defaults to compile_commands.json next to the project.",
            ),
        clangCompatible: z
            .boolean()
            .optional()
            .default(true)
            .describe(
                "Rewrite entries as clang invocations keeping only include paths and macros. " +
                    "Set false to record the verbatim CC-RL command line instead.",
            ),
        includeCcrlHeaders: z
            .boolean()
            .optional()
            .default(true)
            .describe("Append the CC-RL standard headers folder so <stdint.h> etc. resolve."),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "build",
    annotations: {
        title: "CS+ Export compile_commands.json",
        readOnlyHint: false,
        // outputPath is caller-supplied, so a wrong value overwrites whatever it
        // names. The project itself is never touched, but the claim "destroys
        // nothing" is only true when the path is right.
        destructiveHint: true,
        idempotentHint: true,
    },
};

/** CC-RL ships its standard headers in <toolchain>/inc, a sibling of bin. */
function ccrlIncludeDir(config: CsPlusConfig): string | undefined {
    const bin = config.toolchainPaths.ccrlBin;
    if (!bin) return undefined;
    const inc = join(dirname(bin), "inc");
    return existsSync(inc) ? inc : undefined;
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const cli = new CsCli(config);

    return async (args) => {
        const projectPath = args.projectPath as string;
        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }

        const projectDir = dirname(projectPath);
        const outputPath = resolve(
            (args.outputPath as string | undefined) ?? join(projectDir, "compile_commands.json"),
        );
        const clangCompatible = (args.clangCompatible as boolean | undefined) ?? true;
        const includeCcrlHeaders = (args.includeCcrlHeaders as boolean | undefined) ?? true;

        try {
            const result = await cli.run({
                projectPath,
                action: "build-option-list",
                installationVersion: args.installationVersion as string | undefined,
            });

            const bol = parseBolOutput(result.stdout);
            if (bol.steps.length === 0) {
                return errorResult(
                    "No build steps were reported; cannot generate compile_commands.json.\n" +
                        `--- console tail ---\n${result.stdout.slice(-2000)}`,
                );
            }

            const extraIncludePaths: string[] = [];
            if (includeCcrlHeaders) {
                const inc = ccrlIncludeDir(config);
                if (inc) extraIncludePaths.push(inc);
            }

            const entries = toCompileCommands(bol.steps, {
                directory: projectDir,
                clangCompatible,
                extraIncludePaths,
            });

            if (entries.length === 0) {
                return errorResult("No compile or assemble steps found in the build option list.");
            }

            // outputPath is caller-supplied and a typo can name an existing file
            // in the project. The write still goes ahead -- overwriting the
            // previous compile_commands.json is the normal case -- but it is
            // reported, because silently replacing a file nobody meant to touch
            // is not something to discover later.
            const replaced = existsSync(outputPath);

            await writeFile(outputPath, `${JSON.stringify(entries, null, 2)}\n`, "utf-8");

            const cFiles = entries.filter((e) => /\.(c|cc|cpp|cxx)$/i.test(e.file)).length;
            const asmFiles = entries.length - cFiles;

            return successResult(
                [
                    `${replaced ? "Overwrote existing file" : "Wrote"} ${outputPath}`,
                    `Entries: ${entries.length} (${cFiles} C/C++, ${asmFiles} assembly)`,
                    `Mode: ${clangCompatible ? "clang-compatible" : "verbatim CC-RL"}`,
                    extraIncludePaths.length > 0
                        ? `CC-RL headers: ${extraIncludePaths.join(", ")}`
                        : "CC-RL headers: not added",
                    `Build mode: ${bol.buildMode ?? "(unknown)"}`,
                ].join("\n"),
            );
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
