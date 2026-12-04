import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What the MCP client sent alongside one tool call: its cancellation signal and
 * a way to report progress. Carried in AsyncLocalStorage so the 48 handlers keep
 * their one-argument signature and only the code that can use it asks for it.
 *
 * ⚠️ Cancellation is honoured at SAFE POINTS ONLY -- between samples, between
 * polls of a wait. Nothing here kills CS+ or rfp-cli: a hard-killed CS+ never
 * disconnects the debug tool and an E2 Lite then needs a USB replug
 * (CLAUDE.md 0), and an interrupted rfp-cli leaves flash half written. A
 * command already sent to the target always runs to completion.
 */
export interface RequestContext {
    signal?: AbortSignal;
    progress?: (message: string, progress?: number, total?: number) => void;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => Promise<T>): Promise<T> {
    return storage.run(ctx, fn);
}

export function currentRequestContext(): RequestContext {
    return storage.getStore() ?? {};
}

export class CancelledError extends Error {
    constructor(what: string) {
        super(`Cancelled by the client ${what}.`);
        this.name = "CancelledError";
    }
}

/** Throw at a safe point if the client has cancelled this call. */
export function throwIfCancelled(what: string): void {
    if (currentRequestContext().signal?.aborted) throw new CancelledError(what);
}

/** Report progress if the client asked for it; a no-op otherwise. */
export function reportProgress(message: string, progress?: number, total?: number): void {
    currentRequestContext().progress?.(message, progress, total);
}
