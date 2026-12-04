import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import {
    ATTACH_CODE_GENERATOR_BODY,
    type AttachCodeGeneratorResult,
    CREATE_PROJECT_BODY,
    type CreatedProject,
} from "../../scripts/create-project-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { resolveInstallation } from "../../utils/path-resolver.js";

const PROJECT_KINDS = ["Application", "Library", "DebugOnly", "Empty", "CppApplication"] as const;

export const definition: ToolDefinition = {
    name: "csplus_create_project",
    description:
        "Create a new RL78 project. CS+ adds its own startup and device files, so the result " +
        "builds straight away. Note the one thing it cannot do: Code Generator is a checkbox in " +
        "the GUI's new-project dialog with no scripting equivalent, so a project made here " +
        "cannot be driven by csplus_generate_code or the peripheral tools -- for those, create " +
        "it in the GUI with Code Generator ticked.",
    inputSchema: {
        path: z
            .string()
            .describe(
                "Absolute path for the new .mtpj. A missing or different extension is replaced " +
                    "with .mtpj by CS+.",
            ),
        device: z
            .string()
            .describe(
                'Device part number, e.g. "R5F100LE" or "R5F104PL" -- the part, not the family. ' +
                    "csplus_detect_tools lists families for flashing; this wants the exact part.",
            ),
        hostProject: z
            .string()
            .describe(
                "Absolute path to any existing .mtpj. CS+ refuses to run a script without " +
                    "opening a project first (E0218006), so one is needed to host the call. It " +
                    "is not modified and not saved -- any project you already have will do.",
            ),
        withCodeGenerator: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Also give the project a Code Generator configuration, so the peripheral tools " +
                    "and csplus_generate_code work on it. CS+ has no scripting equivalent for the " +
                    "checkbox in its new-project dialog, but the hook behind it can be invoked: " +
                    "the engine then builds the device's configuration itself. Only families the " +
                    "Code Generator plug-in supports can do this -- see the note in the reply if " +
                    "it does not take.",
            ),
        kind: z
            .enum(PROJECT_KINDS)
            .optional()
            .default("Application")
            .describe(
                'What sort of project. "Application" is the normal choice. There is deliberately ' +
                    "no Code Generator option here, because CS+ does not expose one.",
            ),
        compiler: z
            .string()
            .optional()
            .default("CC_RL")
            .describe(
                'Compiler enum member. For RL78 that is "CC_RL" -- with the underscore; "CCRL" ' +
                    "is not a member and fails.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "project",
    annotations: {
        title: "CS+ Create Project",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    const runner = new ScriptRunner(config);

    return async (args) => {
        const path = args.path as string;
        const hostProject = args.hostProject as string;

        if (!isAbsolute(path)) {
            return errorResult(`path must be absolute, got "${path}".`);
        }
        if (!existsSync(hostProject)) {
            return errorResult(
                `hostProject not found: ${hostProject}\n\n` +
                    "CS+ cannot run a script without opening a project, so this needs an " +
                    "existing one to work from. It is neither modified nor saved.",
            );
        }
        if (existsSync(path)) {
            return errorResult(
                `${path} already exists. Creating over it would replace a project that is ` +
                    "already there; delete or rename it first if that is the intent.",
            );
        }

        try {
            const outcome = await runner.run<CreatedProject>({
                projectPath: hostProject,
                body: CREATE_PROJECT_BODY,
                args: {
                    path,
                    device: args.device,
                    kind: args.kind ?? "Application",
                    compiler: args.compiler ?? "CC_RL",
                },
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok || !outcome.data) {
                return errorResult(`CS+ script failed:\n${outcome.error ?? "(no traceback)"}`);
            }
            const data = outcome.data;

            if (data.error) {
                return errorResult(
                    `CS+ would not create the project: ${data.error}\n\n` +
                        `Check the device name ("${args.device}") is a part CS+ knows, and that ` +
                        `the compiler member ("${args.compiler ?? "CC_RL"}") exists -- RL78 uses ` +
                        "CC_RL, with the underscore.",
                );
            }

            // CS+ reporting success and a file existing are separate claims, and
            // they come apart: creating with device "NOT_A_PART" raised nothing,
            // saved without complaint, and wrote no project anywhere. Reported as
            // a result with a warning field, that reads as success -- callers
            // check isError.
            if (!existsSync(path)) {
                return errorResult(
                    `CS+ raised no error, but no project was written to ${path}.\n\n` +
                        `The likeliest cause is the device name: "${args.device}" may not be a ` +
                        "part CS+ knows. It does not reject an unknown one -- it simply produces " +
                        "nothing. Check the exact part number (R5F100LE, R5F104PL, ...); the " +
                        "family names used for flashing are not accepted here.",
                );
            }

            let codeGenerator = null;
            if (args.withCodeGenerator === true) {
                codeGenerator = await attachCodeGenerator(
                    config,
                    path,
                    args.device as string,
                    data.nickname,
                    args.installationVersion as string | undefined,
                );
            }

            return jsonResult({
                path,
                onDisk: true,
                // Confirms CS+ switched to the new project rather than leaving the
                // host open, which is what "created" would otherwise be asserting.
                openProjects: data.openProjects,
                device: args.device,
                kind: args.kind ?? "Application",
                compiler: args.compiler ?? "CC_RL",
                fileCount: data.files.length,
                files: data.files,
                saved: data.saved,
                durationMs: outcome.durationMs,
                family: data.nickname,
                ...(codeGenerator ? { codeGenerator } : {}),
                note: args.withCodeGenerator
                    ? codeGenerator?.attached
                        ? "Code Generator is configured: the peripheral tools and " +
                          "csplus_generate_code work on this project."
                        : "Code Generator could not be attached, so the peripheral tools will " +
                          "report no payload. The likeliest reason is that this family is not one " +
                          "the Code Generator plug-in supports; building and debugging are " +
                          "unaffected."
                    : "Created without Code Generator, so csplus_generate_code, " +
                      "csplus_enable_peripheral and csplus_set_peripheral_config will report no " +
                      "payload. Pass withCodeGenerator:true for those. Everything else (build " +
                      "settings, file management, building, debugging, flashing) works normally.",
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}

/**
 * Give the freshly created project a Code Generator configuration.
 *
 * Separate script run rather than part of the creation one, because the
 * generation bootstrap's safety gate needs to be told which family to expect,
 * and the family is not derivable from the part number -- CS+ keeps that mapping
 * in a DLL, so it has to be read back off the project that was just made.
 *
 * Failure here is reported, never thrown: the project itself was created
 * successfully and is perfectly usable for building, so losing it because the
 * Code Generator plug-in does not cover this family would be the wrong trade.
 */
async function attachCodeGenerator(
    config: CsPlusConfig,
    projectPath: string,
    device: string,
    nickname: string | null,
    installationVersion: string | undefined,
): Promise<{ attached: boolean; family: string | null; error: string | null }> {
    /* "RL78/G14 (ROM:16KB)" -> "RL78G14", which is how the engine names it. */
    const family = nickname
        ? (nickname
              .match(/([A-Z0-9]+)\/([A-Z0-9]+)/i)
              ?.slice(1, 3)
              .join("") ?? null)
        : null;

    try {
        const outcome = await new ScriptRunner(config).run<AttachCodeGeneratorResult>({
            projectPath,
            body: ATTACH_CODE_GENERATOR_BODY,
            args: {
                csRoot: resolveInstallation(config, installationVersion).basePath,
                generate: false,
                expectMcu: device,
                expectFamily: family ?? "",
            },
            installationVersion,
        });

        if (!outcome.ok || !outcome.data) {
            return { attached: false, family, error: outcome.error ?? "no payload" };
        }

        /**
         * The call not throwing is not evidence that it did anything.
         *
         * ProjectCreated is a silent no-op for a family the Code Generator
         * plug-in does not cover: it returns cleanly, and the project gains
         * nothing. Reported on the call alone, every one of the 57 RL78 families
         * claimed a Code Generator and only 11 had one -- measured 2026-08-14.
         *
         * So the verdict is the file: a configuration exists or it does not.
         */
        const hasPayload = readFileSync(projectPath, "utf8").includes("<CodeGenerator>");
        return {
            attached: hasPayload,
            family,
            error: outcome.data.error ?? (hasPayload ? null : "no configuration was written"),
        };
    } catch (err) {
        return { attached: false, family, error: err instanceof Error ? err.message : String(err) };
    }
}
