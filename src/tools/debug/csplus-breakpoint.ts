import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";
import { formatAddress, resolveAddress } from "../../utils/address.js";

export const definition: ToolDefinition = {
    name: "csplus_breakpoint",
    description:
        "Manage breakpoints in an open CS+ debug session: stop when execution reaches an " +
        "address, symbol or source line, or when a VARIABLE is read or written. A data " +
        "breakpoint plus csplus_backtrace answers 'what is writing this?' -- the question an " +
        "execution breakpoint cannot. Also lists, removes and temporarily skips them. " +
        "Breakpoints belong to CS+ rather than to a single session.",
    inputSchema: {
        action: z
            .enum([
                "set",
                "watch",
                "list",
                "delete",
                "enable",
                "disable",
                "clear",
                "skip",
                "unskip",
            ])
            .describe(
                '"set" breaks when execution reaches a place. "watch" breaks when a variable ' +
                    'is accessed, which is how you find out what changes it. "delete", "enable" ' +
                    'and "disable" act on one breakpoint by number (from "list"); "clear" ' +
                    "removes every one of them, which is a poor trade when the one worth keeping " +
                    "is a data watch -- those use scarce hardware break resources.",
            ),
        number: z
            .number()
            .int()
            .positive()
            .optional()
            .describe(
                'For "delete", "enable" and "disable": the breakpoint number reported by ' +
                    '"list". Required -- CS+ treats a missing number as "all of them".',
            ),
        watchOn: z
            .enum(["write", "read", "access"])
            .optional()
            .default("write")
            .describe(
                'For "watch": which accesses stop the target. "write" is the usual choice; ' +
                    '"access" catches reads as well.',
            ),
        watchValue: z
            .number()
            .int()
            .optional()
            .describe(
                'For "watch": stop only when the value written or read is this. Omit to stop ' +
                    "on any access -- useful when a variable is written constantly and only one " +
                    "particular value is the mystery.",
            ),
        accessSize: z
            .number()
            .int()
            .optional()
            .describe(
                'For "watch": restrict to accesses of this width in bits (8, 16, 32, 64). ' +
                    "Omit for any width.",
            ),
        address: z.string().optional().describe('For "set": address, or a symbol such as "main".'),
        sourceFile: z
            .string()
            .optional()
            .describe('For "set": source file, used with sourceLine instead of address.'),
        sourceLine: z.number().int().positive().optional().describe('For "set": 1-based line.'),
        temporary: z
            .boolean()
            .optional()
            .default(false)
            .describe('For "set": delete the breakpoint once it is hit.'),
        breakpointType: z
            .string()
            .optional()
            .describe('For "set": CS+ breakpoint type. Empty (the default) lets CS+ choose.'),
    },
    category: "debug",
    annotations: {
        title: "CS+ Breakpoints",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async (args) => {
        const session = getDebugSession(config);
        const action = args.action as string;

        try {
            switch (action) {
                case "list":
                    return jsonResult({
                        breakpoints: await session.listBreakpoints(),
                        // The socket's list is addresses only; this one carries the
                        // type, so an execution break and a data watch on the same
                        // address can be told apart.
                        details: await session.breakpointInformation().catch(() => undefined),
                    });

                case "delete":
                case "enable":
                case "disable": {
                    const number = args.number as number | undefined;
                    if (number === undefined) {
                        return errorResult(
                            `"${action}" needs the breakpoint number, which "list" reports. ` +
                                "It is not optional here on purpose: CS+ applies these to every " +
                                "breakpoint when the number is left out, so a missing one would " +
                                `${action} the lot.`,
                        );
                    }
                    await session.controlBreakpoint(action, number);
                    return jsonResult({
                        action,
                        number,
                        remaining: await session.breakpointInformation(),
                    });
                }

                case "clear":
                    await session.removeAllBreakpoints();
                    return jsonResult({ cleared: true, breakpoints: [] });

                case "skip":
                case "unskip":
                    await session.skipAllBreakpoints(action === "skip");
                    return jsonResult({ skipping: action === "skip" });

                case "watch": {
                    const target = args.address as string | undefined;
                    if (!target) {
                        return errorResult(
                            'For action "watch", give the variable in address -- a name such as ' +
                                '"task_state", or an address.',
                        );
                    }
                    const watchOn = (args.watchOn as string | undefined) ?? "write";
                    const breakType = (watchOn.charAt(0).toUpperCase() + watchOn.slice(1)) as
                        | "Read"
                        | "Write"
                        | "Access";

                    const number = await session.setDataBreakpoint({
                        address: target,
                        breakType,
                        data: args.watchValue as number | undefined,
                        accessSize: args.accessSize as number | undefined,
                    });

                    return jsonResult({
                        number,
                        watching: target,
                        on: watchOn,
                        ...(args.watchValue !== undefined
                            ? { onlyWhenValueIs: args.watchValue }
                            : {}),
                        note:
                            "Continue the target and poll csplus_debug_status. When it halts, " +
                            "csplus_backtrace names the function that touched it -- that pair is " +
                            "the whole point. Do not use run with waitForBreak: a wait that " +
                            "expires tears the connection down.",
                        breakpoints: await session.listBreakpoints(),
                    });
                }

                case "set": {
                    const file = args.sourceFile as string | undefined;
                    const line = args.sourceLine as number | undefined;
                    const addressSpec = args.address as string | undefined;

                    let address: number;
                    let origin: string;

                    if (file && line) {
                        const resolved = await session.sourceLineAddress(file, line);
                        if (resolved === null) {
                            return errorResult(
                                `No code is generated at ${file}:${line}, so no breakpoint can ` +
                                    "be set there. Pick a line with an executable statement.",
                            );
                        }
                        address = resolved;
                        origin = `${file}:${line}`;
                    } else if (addressSpec) {
                        address = await resolveAddress(session, addressSpec);
                        origin = addressSpec;
                    } else {
                        return errorResult(
                            'For action "set", give either address or both sourceFile and sourceLine.',
                        );
                    }

                    const id = await session.addAddressBreakpoint(
                        address,
                        (args.breakpointType as string | undefined) ?? "",
                        args.temporary === true,
                    );

                    return jsonResult({
                        id,
                        address: formatAddress(address),
                        from: origin,
                        temporary: args.temporary === true,
                        breakpoints: await session.listBreakpoints(),
                    });
                }

                default:
                    return errorResult(`Unknown action: ${action}`);
            }
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
