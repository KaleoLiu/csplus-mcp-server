import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { ScriptRunner } from "../../core/script-runner.js";
import { type DeviceListResult, LIST_DEVICES_BODY } from "../../scripts/create-project-script.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

/**
 * Which RL78 parts this CS+ will build for.
 *
 * Worth a tool of its own because the obvious way to answer it is wrong. The
 * installation ships 790 device files and CS+ offers 889 device names, and
 * neither set contains the other -- so the files on disk cannot answer it.
 *
 * Creating a project for a name CS+ does not have fails the way CS+ usually
 * fails: no error, no file, nothing to read. RL78/G16 looked like an
 * unsupported family for exactly that reason, until this list showed the parts
 * are offered as `R5F1211AxSP` -- with a package suffix -- and that `R5F1211A`
 * is simply not a name it knows. Given the right one, create and build both work.
 *
 * Hence `device`: asking about one part reports the nearest names when it is not
 * offered, which is the difference between "this family is unsupported" and
 * "the name has a suffix".
 */
export const definition: ToolDefinition = {
    name: "csplus_list_devices",
    description:
        "List the RL78 device names this CS+ installation will create projects for, optionally " +
        "filtered. Not the same set as the device files on disk, and neither contains the other. " +
        "Names are exact and some carry a package suffix (R5F1211AxSP), so a part that looks " +
        "unsupported is often just spelled differently -- ask about one with `device` and it " +
        "reports the nearest matches. Worth checking before csplus_create_project, which fails " +
        "silently on a name CS+ does not have: no error, no file.",
    inputSchema: {
        hostProject: z
            .string()
            .describe(
                "Absolute path to any existing .mtpj. CS+ refuses to run a script without a " +
                    "project open (E0218006), so one is needed to host the call. It is neither " +
                    "modified nor saved.",
            ),
        contains: z
            .string()
            .optional()
            .describe(
                'Case-insensitive substring filter, e.g. "R5F104" for RL78/G14 parts. Omit to ' +
                    "list everything.",
            ),
        device: z
            .string()
            .optional()
            .describe(
                "Ask about one exact part instead. Returns whether it is offered, and the " +
                    "nearest names when it is not.",
            ),
        installationVersion: z.string().optional().describe("Specific CS+ installation to use."),
    },
    category: "project",
    annotations: {
        title: "CS+ List Devices",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

/** Names sharing the longest leading run of characters with the one asked for. */
function nearest(devices: string[], wanted: string, limit = 8): string[] {
    const target = wanted.toUpperCase();
    const shared = (name: string) => {
        let i = 0;
        while (i < name.length && i < target.length && name[i] === target[i]) i++;
        return i;
    };
    return [...devices]
        .map((name) => ({ name, score: shared(name.toUpperCase()) }))
        .filter((entry) => entry.score >= 4)
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, limit)
        .map((entry) => entry.name);
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        try {
            const outcome = await new ScriptRunner(config).run<DeviceListResult>({
                projectPath: args.hostProject as string,
                body: LIST_DEVICES_BODY,
                installationVersion: args.installationVersion as string | undefined,
            });

            if (!outcome.ok || !outcome.data) {
                return errorResult(
                    `Could not read the device list. ${outcome.error ?? "No payload was returned."}`,
                );
            }
            const devices = outcome.data.devices ?? [];
            if (outcome.data.error) {
                return errorResult(`CS+ refused the device list: ${outcome.data.error}`);
            }

            const wanted = args.device as string | undefined;
            if (wanted) {
                const offered = devices.some((d) => d.toUpperCase() === wanted.toUpperCase());
                return jsonResult({
                    device: wanted,
                    offered,
                    totalDevices: devices.length,
                    ...(offered
                        ? {}
                        : {
                              nearest: nearest(devices, wanted),
                              note:
                                  "This CS+ will not create a project for that part. It may still " +
                                  "have a device file on disk -- that is a different list, and " +
                                  "csplus_create_project would fail silently rather than " +
                                  "reporting anything.",
                          }),
                });
            }

            const contains = (args.contains as string | undefined)?.toUpperCase();
            const matched = contains
                ? devices.filter((d) => d.toUpperCase().includes(contains))
                : devices;

            return jsonResult({
                totalDevices: devices.length,
                ...(contains ? { filter: args.contains, matched: matched.length } : {}),
                devices: matched,
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
