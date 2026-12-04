import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CsPlusConfig } from "../../src/config/types.js";
import {
    CancelledError,
    currentRequestContext,
    reportProgress,
    runWithRequestContext,
    throwIfCancelled,
} from "../../src/server/request-context.js";
import { jsonResult, type ToolModule } from "../../src/server/tool-interface.js";
import { PROGRESS_HEARTBEAT_MS, ToolRegistry } from "../../src/server/tool-registry.js";

/**
 * Progress and cancellation reach the handlers through AsyncLocalStorage, so
 * the 48 handlers keep one argument. These pin the plumbing; what each tool
 * does with it is tested beside the tool.
 */

describe("jsonResult", () => {
    it("returns an object payload as structuredContent too, identical to the text", () => {
        const r = jsonResult({ a: 1, skip: undefined, when: new Date(0) });
        expect(r.structuredContent).toEqual({ a: 1, when: "1970-01-01T00:00:00.000Z" });
        expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent);
    });

    it("keeps arrays and scalars text-only -- structuredContent must be an object", () => {
        expect(jsonResult([1, 2]).structuredContent).toBeUndefined();
        expect(jsonResult(3).structuredContent).toBeUndefined();
        expect(jsonResult(null).structuredContent).toBeUndefined();
    });
});

describe("request context", () => {
    it("is empty outside a call, so tools work unchanged when nothing is passed", () => {
        expect(currentRequestContext()).toEqual({});
        expect(() => throwIfCancelled("x")).not.toThrow();
        expect(() => reportProgress("x")).not.toThrow();
    });

    it("throws only once the client has cancelled", async () => {
        const ac = new AbortController();
        await runWithRequestContext({ signal: ac.signal }, async () => {
            expect(() => throwIfCancelled("here")).not.toThrow();
            ac.abort();
            expect(() => throwIfCancelled("here")).toThrow(CancelledError);
        });
    });
});

/** Register one fake tool and capture the callback the SDK would call. */
function registerFake(handler: ToolModule["createHandler"]) {
    const registry = new ToolRegistry();
    const mod: ToolModule = {
        definition: {
            name: "fake_tool",
            description: "",
            inputSchema: { x: z.number().optional() },
            category: "debug",
        },
        createHandler: handler,
    };
    // biome-ignore lint/suspicious/noExplicitAny: test seam into the private map
    (registry as any).tools.set("fake_tool", mod);
    let callback: ((args: unknown, extra: unknown) => Promise<unknown>) | undefined;
    const server = {
        registerTool: (_n: string, _c: unknown, cb: typeof callback) => {
            callback = cb;
        },
    } as unknown as McpServer;
    registry.registerAll(server, {} as CsPlusConfig);
    return callback as NonNullable<typeof callback>;
}

describe("tool registry", () => {
    it("passes the client's cancellation signal through to the handler", async () => {
        const ac = new AbortController();
        let seen: AbortSignal | undefined;
        const cb = registerFake(() => async () => {
            seen = currentRequestContext().signal;
            return jsonResult({});
        });
        await cb({}, { signal: ac.signal, sendNotification: vi.fn() });
        expect(seen).toBe(ac.signal);
    });

    it("sends no progress unless the client asked for it", async () => {
        const sendNotification = vi.fn().mockResolvedValue(undefined);
        const cb = registerFake(() => async () => {
            reportProgress("ignored");
            return jsonResult({});
        });
        await cb({}, { signal: new AbortController().signal, sendNotification });
        expect(sendNotification).not.toHaveBeenCalled();
    });

    it("sends heartbeats and tool reports with a strictly increasing progress", async () => {
        vi.useFakeTimers();
        try {
            const sendNotification = vi.fn().mockResolvedValue(undefined);
            const cb = registerFake(() => async () => {
                reportProgress("first", 0, 2);
                await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 2 + 1);
                reportProgress("last", 1, 2);
                return jsonResult({});
            });
            await cb(
                {},
                {
                    signal: new AbortController().signal,
                    sendNotification,
                    _meta: { progressToken: "t1" },
                },
            );
            const sent = sendNotification.mock.calls.map((c) => c[0].params);
            expect(sent.map((p) => p.progress)).toEqual([1, 2, 3, 4]);
            expect(sent.every((p) => p.progressToken === "t1")).toBe(true);
            expect(sent[0].message).toBe("first");
            expect(sent[1].message).toMatch(/fake_tool: still working/);

            // The heartbeat stops with the call.
            await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 3);
            expect(sendNotification).toHaveBeenCalledTimes(4);
        } finally {
            vi.useRealTimers();
        }
    });
});
