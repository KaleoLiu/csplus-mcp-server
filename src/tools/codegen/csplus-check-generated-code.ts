import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    analyseGeneratedFile,
    findRiskyEdits,
    readGenerateMode,
} from "../../core/codegen-guard.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_check_generated_code",
    description:
        "Audit a CS+ project for Code Generator output: which files are generated, where their " +
        "user-code regions are, and how much of each file would be overwritten by regeneration. " +
        "Given a pristine reference copy it also reports edits made outside the safe regions, " +
        "which would be silently lost.",
    inputSchema: {
        projectPath: z.string().describe("Absolute path to the .mtpj project file."),
        referenceDir: z
            .string()
            .optional()
            .describe(
                "Folder holding pristine copies of the generated files (e.g. a git checkout " +
                    "or a backup). When given, changed lines outside user regions are reported.",
            ),
    },
    category: "codegen",
    annotations: {
        title: "CS+ Check Generated Code",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

const SOURCE_EXT = /\.(c|h)$/i;

export function createHandler(_config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const projectPath = args.projectPath as string;
        const referenceDir = args.referenceDir as string | undefined;

        if (!existsSync(projectPath)) {
            return errorResult(`Project file not found: ${projectPath}`);
        }
        if (referenceDir && !existsSync(referenceDir)) {
            return errorResult(`Reference folder not found: ${referenceDir}`);
        }

        const projectDir = dirname(projectPath);

        // The output mode decides whether the user-code markers protect anything.
        let generateMode: ReturnType<typeof readGenerateMode>;
        try {
            generateMode = readGenerateMode(readFileSync(projectPath, "utf-8"));
        } catch {
            generateMode = readGenerateMode("");
        }

        let names: string[];
        try {
            names = readdirSync(projectDir).filter((f) => SOURCE_EXT.test(f));
        } catch (err) {
            return errorResult(
                `Could not list ${projectDir}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }

        const generated: unknown[] = [];
        const handWritten: string[] = [];
        let totalRisky = 0;

        for (const name of names) {
            const abs = join(projectDir, name);
            let source: string;
            try {
                source = readFileSync(abs, "utf-8");
            } catch {
                continue;
            }

            const info = analyseGeneratedFile(basename(abs), source);
            if (!info.isGenerated) {
                handWritten.push(name);
                continue;
            }

            const protectedLines = info.protectedRanges.reduce(
                (sum, r) => sum + (r.to - r.from + 1),
                0,
            );

            let riskyEdits: Array<{ line: number; text: string }> | undefined;
            if (referenceDir) {
                const refPath = join(referenceDir, name);
                if (existsSync(refPath)) {
                    try {
                        riskyEdits = findRiskyEdits(
                            source,
                            readFileSync(refPath, "utf-8"),
                            info.regions,
                        );
                        totalRisky += riskyEdits.length;
                    } catch {
                        // unreadable reference: leave undefined
                    }
                }
            }

            generated.push({
                file: name,
                userCodeRegions: info.regions.length,
                // Empty regions are listed too: they are where new code belongs.
                editableRanges: info.regions.map((r) =>
                    r.firstEditableLine > r.lastEditableLine
                        ? `${r.section}: empty, insert at line ${r.firstEditableLine}`
                        : `${r.section}: ${r.firstEditableLine}-${r.lastEditableLine}`,
                ),
                protectedLines,
                totalLines: info.totalLines,
                ...(riskyEdits ? { riskyEdits } : {}),
            });
        }

        // Built mode-first, not as a generic message with a mode caveat bolted on:
        // when userCodeProtected is false (Overwrite today, and any future mode
        // with the same effect), the old code produced "...move them into a
        // Start/End user code block... NOTE: user-code regions offer no
        // protection" -- telling the caller to do the exact unsafe thing in the
        // same breath as warning them it does not work. Under Overwrite the only
        // correct advice is "separate .c file", said once, not qualified after
        // the fact.
        const verdict = !generateMode.userCodeProtected
            ? `This project is in ${generateMode.mode} mode: regeneration replaces the whole ` +
              "file, including the user-code regions, so no edit to a generated file is safe. " +
              "Move any code you need to keep into a separate .c file added to the project." +
              (referenceDir
                  ? totalRisky === 0
                      ? " (No changed lines were found against the reference copy, but that " +
                        "comparison offers no real protection in this mode.)"
                      : ` ${totalRisky} changed line(s) were found against the reference copy ` +
                        "and will be lost regardless of where in the file they sit."
                  : "")
            : referenceDir
              ? totalRisky === 0
                  ? "No edits outside user-code regions were found."
                  : `WARNING: ${totalRisky} changed line(s) sit outside user-code regions and ` +
                    "will be lost the next time Code Generator runs. Move them into a Start/End " +
                    "user code block, or into a new .c file added to the project."
              : "Pass referenceDir (e.g. a pristine git checkout) to also detect unsafe edits.";

        return jsonResult({
            project: projectPath,
            fileGenerationControl: {
                mode: generateMode.mode,
                raw: generateMode.raw,
                userCodeProtected: generateMode.userCodeProtected,
                summary: generateMode.summary,
            },
            generatedFiles: generated,
            handWrittenFiles: handWritten,
            riskyEditCount: referenceDir ? totalRisky : null,
            verdict,
        });
    };
}
