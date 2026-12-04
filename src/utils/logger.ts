type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3,
};

class Logger {
    private level: LogLevel = "info";

    setLevel(level: LogLevel): void {
        this.level = level;
    }

    debug(message: string, data?: unknown): void {
        this.log("debug", message, data);
    }
    info(message: string, data?: unknown): void {
        this.log("info", message, data);
    }
    warn(message: string, data?: unknown): void {
        this.log("warn", message, data);
    }
    error(message: string, data?: unknown): void {
        this.log("error", message, data);
    }

    private log(level: LogLevel, message: string, data?: unknown): void {
        if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
        const entry = {
            timestamp: new Date().toISOString(),
            level,
            message,
            ...(data !== undefined ? { data } : {}),
        };
        // CRITICAL: write to stderr only. stdout is reserved for MCP JSON-RPC.
        process.stderr.write(`${JSON.stringify(entry, errorReplacer)}\n`);
    }
}

/**
 * An Error has no enumerable properties, so JSON.stringify turns it into `{}`.
 * debug-session.ts learned that the hard way and worked around it at one call
 * site ("the one time this mattered the reason was lost with it"); five others
 * kept passing Error objects -- among them the tool registry, so a tool that
 * failed to load was logged with an empty reason and silently left out of the
 * server. Converting here fixes every call site, nested ones included.
 */
function errorReplacer(_key: string, value: unknown): unknown {
    if (value instanceof Error) {
        return {
            name: value.name,
            message: value.message,
            ...(value.stack ? { stack: value.stack } : {}),
            ...(value.cause !== undefined ? { cause: value.cause } : {}),
        };
    }
    return value;
}

export const logger = new Logger();
