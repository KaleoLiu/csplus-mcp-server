/**
 * Parser for `CubeSuite+.exe /bol` output ("Build Option List").
 *
 * CS+ prints the verbatim tool-chain invocations, one line per build step:
 *
 *   <outputs> : <exe> <arguments>
 *
 * This is the cheapest reliable way to learn a project's real include paths,
 * macros, device file and CPU core without parsing the .mtpj XML.
 */

/** `------ Start build option list(proj, DefaultBuild) ------` */
const SECTION_START = /Start build option list\((.+?), (.+?)\)/;
/** Splits `<outputs> : <command>`; the drive-letter colon has no surrounding spaces. */
const STEP_LINE = /^(.*?) : (.*\.exe .*)$/i;
/** The executable path is unquoted and may contain spaces, so anchor on ".exe". */
const EXE_AND_ARGS = /^(.*?\.exe)\s+(.*)$/i;

export type StepKind = "compile" | "assemble" | "link" | "library" | "hex" | "unknown";

export interface BuildStep {
    kind: StepKind;
    /** Outputs declared to the left of the colon. */
    outputs: string[];
    /** Absolute path to the tool executable. */
    tool: string;
    /** Tokenised arguments, quotes removed. */
    args: string[];
    /** Source files passed to the tool (compile/assemble steps). */
    sources: string[];
    /** `-I` values. */
    includePaths: string[];
    /** `-D` values, as written (`NAME` or `NAME=VALUE`). */
    defines: string[];
    /** `-cpu=` value, e.g. "S2". */
    cpu?: string;
    /** `-dev=` device file path. */
    deviceFile?: string;
    /** `-obj_path=` output folder. */
    objPath?: string;
    /** `-subcommand=` file (link steps). */
    subcommandFile?: string;
}

export interface BolResult {
    project?: string;
    buildMode?: string;
    steps: BuildStep[];
}

const SOURCE_EXT = /\.(c|cc|cpp|cxx|asm|s)$/i;

/**
 * CC-RL packs several values into one switch, comma separated:
 * `-D MACRO_A=1,MACRO_B` and `-I inc1,inc2`. Splitting here keeps each entry
 * usable on its own, which matters when re-emitting them for clang.
 */
function splitCommaList(value: string): string[] {
    return value
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v !== "");
}

/** Split a Windows command line, honouring double quotes. */
export function tokenizeArgs(text: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let inQuotes = false;
    let started = false;

    for (const ch of text) {
        if (ch === '"') {
            inQuotes = !inQuotes;
            started = true;
            continue;
        }
        if (!inQuotes && /\s/.test(ch)) {
            if (started) {
                tokens.push(current);
                current = "";
                started = false;
            }
            continue;
        }
        current += ch;
        started = true;
    }
    if (started) tokens.push(current);
    return tokens;
}

function classify(tool: string, args: string[], sources: string[]): StepKind {
    const exe = tool.toLowerCase();
    if (exe.endsWith("rlink.exe")) return "link";
    if (exe.endsWith("lbgrl.exe")) return "library";
    if (exe.endsWith("asrl.exe")) return "assemble";
    if (exe.endsWith("ccrl.exe")) {
        if (args.some((a) => a === "-c" || a.startsWith("-obj_path"))) {
            return sources.every((s) => /\.(asm|s)$/i.test(s)) && sources.length > 0
                ? "assemble"
                : "compile";
        }
        return "compile";
    }
    return "unknown";
}

function parseStep(outputsText: string, commandText: string): BuildStep | null {
    const m = EXE_AND_ARGS.exec(commandText.trim());
    if (!m) return null;

    const tool = m[1];
    const args = tokenizeArgs(m[2]);

    const sources: string[] = [];
    const includePaths: string[] = [];
    const defines: string[] = [];
    let cpu: string | undefined;
    let deviceFile: string | undefined;
    let objPath: string | undefined;
    let subcommandFile: string | undefined;

    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "-I" || a === "-i") {
            // CC-RL accepts both "-I path" and "-Ipath".
            const next = args[i + 1];
            if (next !== undefined) {
                includePaths.push(...splitCommaList(next));
                i++;
            }
            continue;
        }
        if (a.startsWith("-I") && a.length > 2) {
            includePaths.push(...splitCommaList(a.slice(2)));
            continue;
        }
        if (a === "-D") {
            const next = args[i + 1];
            if (next !== undefined) {
                defines.push(...splitCommaList(next));
                i++;
            }
            continue;
        }
        if (a.startsWith("-D") && a.length > 2) {
            defines.push(...splitCommaList(a.slice(2)));
            continue;
        }
        if (a.startsWith("-cpu=")) {
            cpu = a.slice(5);
            continue;
        }
        if (a.startsWith("-dev=")) {
            deviceFile = a.slice(5);
            continue;
        }
        if (a.startsWith("-obj_path=")) {
            objPath = a.slice(10);
            continue;
        }
        if (a.startsWith("-subcommand=")) {
            subcommandFile = a.slice(12);
            continue;
        }
        if (!a.startsWith("-") && SOURCE_EXT.test(a)) {
            sources.push(a);
        }
    }

    return {
        kind: classify(tool, args, sources),
        outputs: outputsText.trim().split(/\s+/).filter(Boolean),
        tool,
        args,
        sources,
        includePaths,
        defines,
        cpu,
        deviceFile,
        objPath,
        subcommandFile,
    };
}

export function parseBolOutput(stdout: string): BolResult {
    const lines = stdout.replace(/\r\n/g, "\n").split("\n");
    const steps: BuildStep[] = [];
    let project: string | undefined;
    let buildMode: string | undefined;

    for (const rawLine of lines) {
        const line = rawLine
            .replace(/^>+/, "")
            .replace(/^\[[A-Za-z]+\](Build Tool)?/, "")
            .trim();
        if (line === "") continue;

        const section = SECTION_START.exec(line);
        if (section) {
            project ??= section[1];
            buildMode ??= section[2];
            continue;
        }

        const step = STEP_LINE.exec(line);
        if (step) {
            const parsed = parseStep(step[1], step[2]);
            if (parsed) steps.push(parsed);
        }
    }

    return { project, buildMode, steps };
}

export interface CompileCommand {
    directory: string;
    file: string;
    arguments: string[];
}

export interface CompileCommandsOptions {
    /** Project folder; becomes the `directory` field and the base for relative paths. */
    directory: string;
    /**
     * Rewrite entries for a clang-based indexer (clangd). CC-RL's own switches are
     * not understood by clang, so only the portable ones are kept.
     */
    clangCompatible?: boolean;
    /** Extra include roots to append, e.g. the CC-RL standard headers folder. */
    extraIncludePaths?: string[];
}

/**
 * Turn parsed build steps into compile_commands.json entries, one per source file.
 *
 * In clang-compatible mode the CC-RL driver and its target switches are dropped and
 * replaced with `clang -c -I... -D...`, which is enough for an indexer to resolve
 * headers and macros. The raw mode keeps the exact CC-RL invocation instead.
 */
export function toCompileCommands(
    steps: BuildStep[],
    options: CompileCommandsOptions,
): CompileCommand[] {
    const { directory, clangCompatible = true, extraIncludePaths = [] } = options;
    const entries: CompileCommand[] = [];

    for (const step of steps) {
        if (step.kind !== "compile" && step.kind !== "assemble") continue;

        for (const source of step.sources) {
            if (clangCompatible) {
                const args = ["clang", "-c"];
                for (const inc of [...step.includePaths, ...extraIncludePaths]) {
                    args.push("-I", inc);
                }
                for (const def of step.defines) args.push(`-D${def}`);
                args.push(source);
                entries.push({ directory, file: source, arguments: args });
            } else {
                // Keep the real invocation but narrow it to this one source file.
                const args = [
                    step.tool,
                    ...step.args.filter((a) => !step.sources.includes(a)),
                    source,
                ];
                entries.push({ directory, file: source, arguments: args });
            }
        }
    }

    return entries;
}
