import type { CsPlusConfig } from "../config/types.js";
import { logger } from "../utils/logger.js";
import { resolveCsPlusCliExe } from "../utils/path-resolver.js";
import { type ProcessResult, ProcessRunner } from "../utils/process-runner.js";
import { assertNotSubProject } from "./script-runner.js";

/**
 * CS+ command-line actions. Semantics per the Project Operation manual
 * ("2.13 Manipulate CS+ on the Command Line").
 *
 * Note `/bcb` is "clean then build", NOT a batch build.
 */
export type CsCliAction =
    /** Incremental build. */
    | "build"
    /** Rebuild everything. */
    | "rebuild"
    /** Clean only. */
    | "clean"
    /** Clean, then build. */
    | "clean-build"
    /** Dump the full tool-chain command lines for every build mode. */
    | "build-option-list";

const ACTION_FLAG: Record<CsCliAction, string> = {
    build: "/bb",
    rebuild: "/br",
    clean: "/bc",
    "clean-build": "/bcb",
    "build-option-list": "/bol",
};

/**
 * CS+ localises its console output to the display language, and this project's
 * parser matches English markers ("Build ended(Error:N, Warning:M)"). Forcing
 * en-US keeps the output parseable regardless of the user's OS language.
 *
 * It also avoids unrecoverable mojibake: CS+ encodes the console stream in the
 * OEM code page, so on a cp950 machine Japanese output has its kana replaced
 * with "?" at the source -- measured, and warned about in the manual's Note 2.
 */
const FORCED_DISPLAY_LANGUAGE = "en-US";

export interface CsCliOptions {
    projectPath: string;
    action: CsCliAction;
    /**
     * Build mode name. When omitted CS+ uses DefaultBuild.
     *
     * Naming a mode that does not exist is an ERROR, not a copy of DefaultBuild:
     * CS+ prints "(E0218002)Illegal command-line options were specified." with
     * "A non-existing build mode was specified.(E0218001)" and leaves the project
     * untouched. The Project Operation manual claims both behaviours in adjacent
     * sentences; the error is what actually happens (measured on CS+ V8.16.00).
     */
    buildMode?: string;
    /** Plug-in folder names not to load, e.g. ["InCarTools"] to dodge a known build error. */
    disablePlugins?: string[];
    /**
     * Override the forced en-US display language. Only set this to reproduce a
     * user's localised output; it will break parsing.
     */
    displayLanguage?: string;
    timeoutMs?: number;
    installationVersion?: string;
}

/** Windows fatal status codes, as seen through a Node pipe. */
const FATAL_EXIT = new Map<number, string>([
    [0xc0000005, "access violation"],
    [0xc0000374, "heap corruption"],
    [0xc00000fd, "stack overflow"],
    [0xc000013a, "terminated by Ctrl+C"],
]);

/**
 * Explain a non-zero exit, or null when there is nothing to say.
 *
 * "CS+ always exits 0" holds for builds that actually ran, failures included.
 * It does NOT hold when the command line itself is rejected: CS+ prints its
 * error, then faults in a native destructor on the way out, and Node sees
 * 0xC0000005 through the pipe. Redirecting to a file instead of a pipe hides
 * this -- cmd and bash both report 0 for the same invocation.
 *
 * stdout is already complete when the fault happens, so callers must still
 * parse it; this only adds context.
 */
export function describeAbnormalExit(exitCode: number | null): string | null {
    if (exitCode === null || exitCode === 0) return null;
    const unsigned = exitCode >>> 0;
    const named = FATAL_EXIT.get(unsigned);
    const hex = `0x${unsigned.toString(16).toUpperCase()}`;
    return named
        ? `CS+ terminated abnormally (${hex}, ${named}). This happens when CS+ rejects the ` +
              "command line; the messages above were emitted before the fault and are complete."
        : `CS+ exited with ${exitCode} (${hex}).`;
}

export class CsCli {
    private config: CsPlusConfig;
    private processRunner = new ProcessRunner();

    constructor(config: CsPlusConfig) {
        this.config = config;
    }

    buildArgs(options: CsCliOptions): string[] {
        const args: string[] = [ACTION_FLAG[options.action]];
        // /bol takes no build-mode operand; the others accept an optional one.
        if (options.buildMode && options.action !== "build-option-list") {
            args.push(options.buildMode);
        }
        if (options.disablePlugins?.length) {
            args.push("/np", options.disablePlugins.join(","));
        }
        // Manual order: action, plug-in options, /lang, then the project file last.
        args.push("/lang", options.displayLanguage ?? FORCED_DISPLAY_LANGUAGE);
        args.push(options.projectPath);
        return args;
    }

    async run(options: CsCliOptions): Promise<ProcessResult> {
        // A subproject cannot be built on its own; CS+ answers E0218002/E0218006
        // and the report then says "Build FAILED" with an illegal-command-line
        // diagnostic, which reads like the project is broken rather than like the
        // wrong file was named.
        assertNotSubProject(options.projectPath);
        const exe = resolveCsPlusCliExe(this.config, options.installationVersion);
        const args = this.buildArgs(options);
        logger.debug("CS+ CLI", { exe, args });

        return this.processRunner.run(exe, args, {
            timeoutMs: options.timeoutMs ?? this.config.timeouts.buildMs,
            codepage: this.config.consoleCodepage,
        });
    }
}
