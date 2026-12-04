import type { CsPlusConfig } from "../../config/types.js";
import { getDebugSession } from "../../core/debug-session.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

export const definition: ToolDefinition = {
    name: "csplus_debug_status",
    description:
        "Report whether a CS+ debug session is open, which project it holds, and whether the " +
        "target is currently running or halted.",
    inputSchema: {},
    category: "debug",
    annotations: {
        title: "CS+ Debug Status",
        readOnlyHint: true,
        idempotentHint: true,
    },
};

export function createHandler(config: CsPlusConfig): ToolHandler {
    return async () => {
        try {
            const info = await getDebugSession(config).info();
            return jsonResult({
                ...info,
                targetState:
                    info.running === null ? "unknown" : info.running ? "running" : "halted",
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
