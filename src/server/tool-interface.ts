import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { CsPlusConfig } from "../config/types.js";

export type ToolCategory =
    | "project"
    | "build"
    | "config"
    | "codegen"
    | "debug"
    | "flash"
    | "analysis";

export interface ToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, z.ZodTypeAny>;
    category: ToolCategory;
    annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}

export type ToolHandler = (args: Record<string, unknown>) => Promise<CallToolResult>;

export type ToolResult = CallToolResult;

export interface ToolModule {
    definition: ToolDefinition;
    createHandler: (config: CsPlusConfig) => ToolHandler;
}

/**
 * The three result builders every tool uses. They live here rather than in a
 * separate module because they produce `ToolResult`, which is declared above --
 * splitting them out meant each of the 45 tools importing two modules to get one
 * contract, and a directory called `types/` whose only content was runtime code.
 */

/** Helper to create a success text result */
export function successResult(text: string): {
    content: Array<{ type: "text"; text: string }>;
} {
    return { content: [{ type: "text" as const, text }] };
}

/**
 * Helper to create an error text result.
 *
 * Callers check `isError`; a result that merely carries a `warning` field reads
 * as success. Anything that did not do what it said must come back through here.
 */
export function errorResult(text: string): {
    content: Array<{ type: "text"; text: string }>;
    isError: true;
} {
    return { content: [{ type: "text" as const, text }], isError: true };
}

/**
 * Serialise a payload as pretty JSON in a success result.
 *
 * An object payload is also returned as `structuredContent` (MCP 2025-06-18+),
 * so a client can use the fields without parsing text. The text copy stays:
 * the spec asks for it, and older clients read nothing else. Arrays and scalars
 * are text only -- structuredContent must be a JSON object.
 */
export function jsonResult(payload: unknown): {
    content: Array<{ type: "text"; text: string }>;
    structuredContent?: Record<string, unknown>;
} {
    const result = successResult(JSON.stringify(payload, null, 2));
    if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
        // Round-trip so the structured copy is exactly what the text says
        // (no undefined fields, no class instances, Dates as strings).
        return {
            ...result,
            structuredContent: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
        };
    }
    return result;
}
