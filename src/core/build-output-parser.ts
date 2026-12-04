/**
 * Parser for CS+ build console output.
 *
 * CS+ exits with code 0 whether a build succeeded, failed, or the command line was
 * rejected, so this parser is the only source of truth for build outcome.
 */

/** CC-RL evaluation-period notices. Emitted on every build; not actionable. */
const LICENCE_NOISE = new Set(["W0511186", "W0561018"]);

/** `r_main.c(87):E0520029:Expected an expression` */
const DIAGNOSTIC_WITH_FILE = /^(.+?)\((\d+)\):([EWMF]\d{7}):(.*)$/;
/**
 * `W0561018:The evaluation period of CC-RL V1 ...` (toolchain-level, no file).
 * Linker errors also take this shape -- `E0562310:Undefined external symbol
 * "_foo" referenced in "DefaultBuild\r_main.obj"` -- so a link failure carries
 * no file/line and names the object file inside the message instead.
 */
const DIAGNOSTIC_BARE = /^([EWMF]\d{7}):(.*)$/;
/**
 * CS+'s own IDE-level errors, which do NOT use the toolchain's `CODE:message`
 * shape. A rejected command line prints:
 *
 *   N:[Error]
 *     (E0218002)Illegal command-line options were specified.
 *     ...CommandLineArgumentException: A non-existing build mode was specified.(E0218001)
 *
 * The code is parenthesised, leading on the summary line and trailing on the
 * line that gives the direct cause. Without these two patterns a rejected
 * invocation reports "build failed" with no diagnostics at all.
 */
const IDE_DIAGNOSTIC_LEADING = /^\(([EWMF]\d{7})\)(.*)$/;
const IDE_DIAGNOSTIC_TRAILING = /^(.*?)\(([EWMF]\d{7})\)\s*$/;
/** `RenesasElectronics.MicomTool.CommandLineArgumentException: ` -- noise before the real text. */
const DOTNET_EXCEPTION_PREFIX = /^[A-Za-z][\w.]*(?:Exception|Error):\s*/;
/** `------ Build ended(Error:1, Warning:3)(proj, DefaultBuild) ------` */
const BUILD_ENDED = /Build ended\(Error:(\d+), Warning:(\d+)\)\((.+?), (.+?)\)/;
/** `========== Ended(Success:1 Projects, Failed:0 Projects)(time) ==========` */
const OVERALL_ENDED = /Ended\(Success:(\d+) Projects, Failed:(\d+) Projects\)/;
/** `------ Start build(proj, DefaultBuild) ------` */
const BUILD_STARTED = /Start build\((.+?), (.+?)\)/;

const DIFF_SECTION_START = "Difference information about project";
const DIFF_SECTION_END = "========================================";

export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
    severity: Severity;
    /** Renesas message code, e.g. "E0520029". */
    code: string;
    message: string;
    /** Relative to the project folder, as CS+ reports it. Absent for toolchain-level messages. */
    file?: string;
    line?: number;
}

export interface BuildSummary {
    project: string;
    buildMode: string;
    errors: number;
    warnings: number;
}

export interface BuildOutcome {
    /**
     * True only when CS+ reported zero failed projects. Callers that produce
     * artifacts should additionally confirm the .abs/.mot exists.
     */
    success: boolean;
    diagnostics: Diagnostic[];
    summaries: BuildSummary[];
    projectsSucceeded: number | null;
    projectsFailed: number | null;
    /** Files CS+ reported as being compiled, in order. */
    compiledFiles: string[];
    /** True when the project was created with an older compiler and CS+ migrated it in memory. */
    compilerVersionMigrated: boolean;
    /** Licence-noise diagnostics that were filtered out. */
    suppressed: Diagnostic[];
}

function severityFromCode(code: string): Severity {
    switch (code[0]) {
        case "E":
        case "F":
            return "error";
        case "W":
            return "warning";
        default:
            return "info";
    }
}

/**
 * Strip the "Difference information about project" block. Projects built with an
 * older CC-RL emit dozens of lines of option-migration notes on every build.
 */
function stripDiffSection(lines: string[]): { lines: string[]; migrated: boolean } {
    const kept: string[] = [];
    let inDiff = false;
    let migrated = false;

    for (const line of lines) {
        if (!inDiff && line.includes(DIFF_SECTION_START)) {
            inDiff = true;
            migrated = true;
            continue;
        }
        if (inDiff) {
            // The block is closed by a rule of '=' characters.
            if (line.includes(DIFF_SECTION_END)) inDiff = false;
            continue;
        }
        kept.push(line);
    }
    return { lines: kept, migrated };
}

/**
 * Recognise one diagnostic line in any of the four shapes CS+ emits.
 * Returns null for ordinary output.
 */
function extractDiagnostic(line: string): Diagnostic | null {
    const withFile = DIAGNOSTIC_WITH_FILE.exec(line);
    if (withFile) {
        return {
            severity: severityFromCode(withFile[3]),
            code: withFile[3],
            message: withFile[4].trim(),
            file: withFile[1].trim(),
            line: Number(withFile[2]),
        };
    }

    const bare = DIAGNOSTIC_BARE.exec(line);
    if (bare) {
        return {
            severity: severityFromCode(bare[1]),
            code: bare[1],
            message: bare[2].trim(),
        };
    }

    const leading = IDE_DIAGNOSTIC_LEADING.exec(line);
    if (leading) {
        return {
            severity: severityFromCode(leading[1]),
            code: leading[1],
            message: leading[2].trim(),
        };
    }

    const trailing = IDE_DIAGNOSTIC_TRAILING.exec(line);
    if (trailing) {
        return {
            severity: severityFromCode(trailing[2]),
            code: trailing[2],
            // Drop the .NET exception class name; the text after it is the reason.
            message: trailing[1].replace(DOTNET_EXCEPTION_PREFIX, "").trim(),
        };
    }

    return null;
}

/**
 * Extract diagnostics from raw tool output, e.g. a direct ccrl.exe run.
 * Licence-period notices are separated out rather than reported as warnings.
 */
export function parseDiagnostics(text: string): {
    diagnostics: Diagnostic[];
    suppressed: Diagnostic[];
} {
    const diagnostics: Diagnostic[] = [];
    const suppressed: Diagnostic[] = [];

    for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
        const line = rawLine.trim();
        if (line === "") continue;

        const diag = extractDiagnostic(line);
        if (diag) (LICENCE_NOISE.has(diag.code) ? suppressed : diagnostics).push(diag);
    }

    return { diagnostics, suppressed };
}

export function parseBuildOutput(stdout: string): BuildOutcome {
    const raw = stdout.replace(/\r\n/g, "\n").split("\n");
    const { lines, migrated } = stripDiffSection(raw);

    const diagnostics: Diagnostic[] = [];
    const suppressed: Diagnostic[] = [];
    const summaries: BuildSummary[] = [];
    const compiledFiles: string[] = [];
    let projectsSucceeded: number | null = null;
    let projectsFailed: number | null = null;

    for (const rawLine of lines) {
        // CS+ prefixes some lines with ">>>" or a "[Severity]Build Tool" header.
        const line = rawLine
            .replace(/^>+/, "")
            .replace(/^\[[A-Za-z]+\](Build Tool)?/, "")
            .trim();
        if (line === "") continue;

        const ended = BUILD_ENDED.exec(line);
        if (ended) {
            summaries.push({
                errors: Number(ended[1]),
                warnings: Number(ended[2]),
                project: ended[3],
                buildMode: ended[4],
            });
            continue;
        }

        const overall = OVERALL_ENDED.exec(line);
        if (overall) {
            projectsSucceeded = Number(overall[1]);
            projectsFailed = Number(overall[2]);
            continue;
        }

        if (BUILD_STARTED.test(line)) continue;

        // `>r_main.c r_systeminit.c ...` lists the files being compiled.
        if (rawLine.trimStart().startsWith(">") && !line.includes("(")) {
            for (const f of line.split(/\s+/)) {
                if (/\.(c|cpp|cc|asm|s)$/i.test(f)) compiledFiles.push(f);
            }
            continue;
        }

        const diag = extractDiagnostic(line);
        if (diag) (LICENCE_NOISE.has(diag.code) ? suppressed : diagnostics).push(diag);
    }

    // Prefer the overall tally; fall back to per-project summaries when a build
    // was rejected before it started (e.g. an unknown build mode).
    const success =
        projectsFailed !== null
            ? projectsFailed === 0
            : summaries.length > 0 && summaries.every((s) => s.errors === 0);

    return {
        success,
        diagnostics,
        summaries,
        projectsSucceeded,
        projectsFailed,
        compiledFiles,
        compilerVersionMigrated: migrated,
        suppressed,
    };
}

/**
 * How many diagnostics the text report lists before truncating.
 *
 * One bad include path can produce a warning per source file per macro, which
 * on an old project runs to thousands of lines -- the "old project build output
 * blows up" trap in CLAUDE.md §5. Nobody acts on the four-hundredth duplicate warning, and
 * burying the first error under them is worse than not showing them at all.
 */
const MAX_REPORTED_DIAGNOSTICS = 200;

/** Render a compact human-readable report for the MCP text result. */
export function formatBuildReport(outcome: BuildOutcome, extra?: string[]): string {
    const head = outcome.success ? "Build SUCCEEDED" : "Build FAILED";
    const errors = outcome.diagnostics.filter((d) => d.severity === "error");
    const warnings = outcome.diagnostics.filter((d) => d.severity === "warning");

    const lines = [
        head,
        `Projects: ${outcome.projectsSucceeded ?? "?"} succeeded, ${outcome.projectsFailed ?? "?"} failed`,
        `Diagnostics: ${errors.length} error(s), ${warnings.length} warning(s)` +
            (outcome.suppressed.length > 0
                ? ` (${outcome.suppressed.length} licence notice(s) suppressed)`
                : ""),
    ];

    if (outcome.compilerVersionMigrated) {
        lines.push(
            "Note: project was created with an older compiler; CS+ migrated its options in memory " +
                "(the .mtpj file is not modified).",
        );
    }

    for (const s of outcome.summaries) {
        lines.push(`  [${s.project} / ${s.buildMode}] errors=${s.errors} warnings=${s.warnings}`);
    }

    if (outcome.diagnostics.length > 0) {
        lines.push("", "--- Diagnostics ---");
        // Errors first, so a truncated list never hides the reason the build
        // failed behind a few hundred warnings from a stale include path.
        const ordered = [
            ...outcome.diagnostics.filter((d) => d.severity === "error"),
            ...outcome.diagnostics.filter((d) => d.severity !== "error"),
        ];
        for (const d of ordered.slice(0, MAX_REPORTED_DIAGNOSTICS)) {
            const where = d.file ? `${d.file}:${d.line ?? 0}: ` : "";
            lines.push(`${where}${d.severity} ${d.code}: ${d.message}`);
        }
        const hidden = ordered.length - MAX_REPORTED_DIAGNOSTICS;
        if (hidden > 0) {
            lines.push(
                `... and ${hidden} more diagnostic(s), least severe first. ` +
                    "Fix these and rebuild, or read the raw output for the rest.",
            );
        }
    }

    if (extra && extra.length > 0) lines.push("", ...extra);
    return lines.join("\n");
}
