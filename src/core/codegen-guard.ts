/**
 * Guard for CS+ Code Generator output.
 *
 * The Code Generator regenerates `r_cg_*.c/h`, `r_systeminit.c` and `r_main.c` from
 * the peripheral settings stored in the project. Everything outside the marked user
 * regions is overwritten, silently and without warning. Regeneration can now be
 * triggered headlessly (see `csplus_generate_code`) as well as from the GUI's
 * "Generate Code" button, so the damage can land at any time, long after the
 * edit was made -- there is no reliable "nobody will regenerate this" assumption
 * to lean on.
 *
 * These helpers let a caller find the regions that survive, and detect edits that
 * would not.
 */

/** Matches the generator-emitted "Start user code for <section>." marker line. */
const START_MARKER =
    /\/\*\s*Start user code(?:\s+for\s+([^.]*?))?\s*\.\s*Do not edit comment generated here\s*\*\//i;
const END_MARKER = /\/\*\s*End user code\s*\.\s*Do not edit comment generated here\s*\*\//i;

/** Files the Code Generator owns. `_user.c` files are generated too. */
const GENERATED_NAME = /^(r_cg_.*\.(c|h)|r_systeminit\.c|r_main\.c)$/i;

/** Header line the generator stamps into every file it owns. */
const GENERATOR_BANNER = /Code\s*Generator\s+for\s+\S+/i;

/**
 * Split source into lines the same way regardless of how the file was saved, so
 * `findUserCodeRegions` and `findRiskyEdits` agree on line numbers whatever the
 * encoding: strip a leading UTF-8 BOM (`readFileSync(path, "utf-8")` keeps it as
 * a literal U+FEFF character instead of stripping it), then treat CRLF, bare CR
 * and LF all as one line break before splitting.
 */
function toLines(source: string): string[] {
    const withoutBom = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
    return withoutBom.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * The project's [Generate File Mode] > [File generation control] setting, stored in
 * the .mtpj inside the escaped Code Generator block. It decides what regeneration
 * does to an existing file, and therefore whether the user-code rule applies at all.
 *
 * Verified on 2026-08-04 against a real "Generate Code" run in Merge mode: all 12
 * generated files were rewritten, every marked region survived, and every line
 * outside them was lost.
 */
export type GenerateMode = "Merge" | "Overwrite" | "DoNothing" | "unknown";

/** Escaped XML, so the tag brackets are &lt;/&gt; while the quotes stay literal. */
const GENERATE_TYPE = /GenerateType[^=]*Text="([^"]+)"/;

export interface GenerateModeInfo {
    mode: GenerateMode;
    raw: string | null;
    /** True when the Start/End user-code markers actually protect their contents. */
    userCodeProtected: boolean;
    summary: string;
}

export function readGenerateMode(projectFileText: string): GenerateModeInfo {
    const raw = GENERATE_TYPE.exec(projectFileText)?.[1] ?? null;

    switch (raw?.toLowerCase()) {
        case "merge":
            return {
                mode: "Merge",
                raw,
                userCodeProtected: true,
                summary:
                    "Merge mode: regeneration keeps whatever sits between the Start/End user " +
                    "code markers and discards everything else in the file.",
            };
        case "overwrite":
            return {
                mode: "Overwrite",
                raw,
                userCodeProtected: false,
                summary:
                    "OVERWRITE mode: regeneration replaces the whole file. Even the user-code " +
                    "regions are lost, so NO edit to a generated file is safe. Put your code " +
                    "in a separate .c file added to the project.",
            };
        case "donothing":
        case "do nothing":
            return {
                mode: "DoNothing",
                raw,
                userCodeProtected: true,
                summary:
                    "Do-nothing mode: an existing file is never rewritten, so edits are safe " +
                    "until the file is deleted or the mode is changed.",
            };
        default:
            return {
                mode: "unknown",
                raw,
                userCodeProtected: true,
                summary:
                    "The project's file generation control could not be read; Merge is assumed. " +
                    "Check [Code Generator Setting] > [Generate File Mode] before relying on " +
                    "the user-code markers.",
            };
    }
}

export interface UserCodeRegion {
    /** Section name from the marker, e.g. "global", "include", "pragma". */
    section: string;
    /** 1-based line of the Start marker. */
    startLine: number;
    /** 1-based line of the End marker. */
    endLine: number;
    /** 1-based first line that may be edited (startLine + 1). */
    firstEditableLine: number;
    /** 1-based last line that may be edited (endLine - 1); below firstEditableLine when empty. */
    lastEditableLine: number;
    /** Current contents between the markers. */
    content: string;
}

export interface GeneratedFileInfo {
    /** True when the file looks like Code Generator output. */
    isGenerated: boolean;
    /** Why we think so. */
    reasons: string[];
    regions: UserCodeRegion[];
    totalLines: number;
    /** Line ranges NOT inside any user region -- these are overwritten on regeneration. */
    protectedRanges: Array<{ from: number; to: number }>;
    /**
     * Count of Start/End markers that could not be paired up: an unterminated
     * Start, an End with no Start open, or a Start that opens while another is
     * still open. Any of these means the file's markers are corrupt -- a bad
     * merge, a hand-typed marker, a truncated save -- so `regions` is necessarily
     * incomplete. A caller must not read "not listed in regions" as "therefore
     * safe to treat the normal way"; surface this count so the file gets flagged
     * for a human to look at instead of silently mis-parsed.
     */
    unbalancedMarkers: number;
}

function isGeneratedName(fileName: string): boolean {
    return GENERATED_NAME.test(fileName);
}

interface MarkerParseResult {
    regions: UserCodeRegion[];
    unbalancedMarkers: number;
}

/**
 * Walk the file line by line pairing Start/End markers. Any marker that cannot
 * be safely paired is dropped from `regions` and counted in `unbalancedMarkers`
 * rather than guessed at -- e.g. a second Start opening before the first one's
 * End means the first Start's content is abandoned (not "the rest of the file
 * is now one big editable region", and not "guess it closes at the next End").
 * This keeps the failure mode conservative: malformed markers make less of the
 * file look editable, never more.
 */
function parseMarkers(lines: string[]): MarkerParseResult {
    const regions: UserCodeRegion[] = [];
    let unbalancedMarkers = 0;
    let open: { section: string; startLine: number } | null = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const startMatch = START_MARKER.exec(line);

        if (startMatch) {
            if (open !== null) {
                // Nested Start: the previously open region never got its End, so
                // it is dropped (not emitted as a region) and counted as broken.
                unbalancedMarkers++;
            }
            open = { section: (startMatch[1] ?? "").trim() || "unnamed", startLine: i + 1 };
            continue;
        }

        if (END_MARKER.test(line)) {
            if (open === null) {
                // An End with nothing open: an orphan, most likely a duplicated
                // or hand-typed marker. Ignored rather than paired with a Start
                // it does not belong to.
                unbalancedMarkers++;
                continue;
            }
            const startLine = open.startLine;
            const endLine = i + 1;
            regions.push({
                section: open.section,
                startLine,
                endLine,
                firstEditableLine: startLine + 1,
                lastEditableLine: endLine - 1,
                content: lines.slice(startLine, endLine - 1).join("\n"),
            });
            open = null;
        }
    }

    if (open !== null) {
        // Unterminated Start at EOF: never becomes a region, so nothing after it
        // is ever treated as editable.
        unbalancedMarkers++;
    }

    return { regions, unbalancedMarkers };
}

/**
 * Locate the user-code regions in a generated source file.
 *
 * Markers are matched line-wise; any marker that cannot be safely paired (an
 * unterminated Start, an orphan End, a Start nested inside another) is dropped
 * rather than guessed at -- see `parseMarkers`. Use `analyseGeneratedFile` if
 * you also need to know whether that happened (`unbalancedMarkers`); this
 * function only returns the regions that parsed cleanly.
 *
 * Note on false positives: the match is a plain text search, the same as the
 * generator itself appears to do (see docs/experiments/codegen-probe, where a line
 * inside a user region reading like ordinary text survived verbatim). A string
 * literal that happens to contain the exact marker text will be read as a real
 * marker. That is deliberately not special-cased here -- there is no way to
 * verify what the real generator does with such a line without triggering
 * regeneration against it, and guessing wrong in the "permissive" direction is
 * the more dangerous failure mode.
 */
export function findUserCodeRegions(source: string): UserCodeRegion[] {
    return parseMarkers(toLines(source)).regions;
}

/** Complement of the user regions: everything the generator will overwrite. */
function computeProtectedRanges(
    regions: UserCodeRegion[],
    totalLines: number,
): Array<{ from: number; to: number }> {
    const ranges: Array<{ from: number; to: number }> = [];
    let cursor = 1;

    for (const r of regions) {
        // The marker lines themselves are generated, so the protected block runs
        // up to and including the Start marker.
        if (r.startLine >= cursor) ranges.push({ from: cursor, to: r.startLine });
        cursor = r.endLine;
    }
    if (cursor <= totalLines) ranges.push({ from: cursor, to: totalLines });

    return ranges;
}

export function analyseGeneratedFile(fileName: string, source: string): GeneratedFileInfo {
    const lines = toLines(source);
    const { regions, unbalancedMarkers } = parseMarkers(lines);
    const totalLines = lines.length;

    const reasons: string[] = [];
    if (isGeneratedName(fileName)) reasons.push(`file name matches Code Generator output`);
    if (GENERATOR_BANNER.test(source))
        reasons.push("file header carries the Code Generator banner");
    if (regions.length > 0) reasons.push(`contains ${regions.length} user code region(s)`);

    return {
        isGenerated: reasons.length > 0,
        reasons,
        regions,
        totalLines,
        protectedRanges: computeProtectedRanges(regions, totalLines),
        unbalancedMarkers,
    };
}

/** True when a 1-based line sits inside an editable user region. */
export function isLineEditable(regions: UserCodeRegion[], line: number): boolean {
    return regions.some((r) => line > r.startLine && line < r.endLine);
}

export interface RiskyEdit {
    line: number;
    text: string;
}

/** One step of a line-level diff between `cur` and `ref`. */
type LineOp =
    | { type: "equal"; curIndex: number }
    | { type: "insert"; curIndex: number }
    | { type: "delete" };

/**
 * LCS table is O(n*m) in time and memory. That is fine for the few-hundred-line
 * files Code Generator produces, but not guaranteed for arbitrary input, so
 * pathologically large pairs fall back to a cheap positional compare instead of
 * risking a multi-second hang or an out-of-memory table.
 */
const LCS_CELL_LIMIT = 4_000_000;

/**
 * Diff two line arrays. Returns an edit script (equal/insert/delete) that
 * aligns unchanged lines across insertions and deletions, using the classic
 * longest-common-subsequence backtrack.
 */
function diffLines(cur: string[], ref: string[]): LineOp[] {
    const n = cur.length;
    const m = ref.length;

    if (n * m > LCS_CELL_LIMIT) {
        const ops: LineOp[] = [];
        const max = Math.max(n, m);
        for (let i = 0; i < max; i++) {
            if (i < n && i < m && cur[i] === ref[i]) ops.push({ type: "equal", curIndex: i });
            else if (i < n) ops.push({ type: "insert", curIndex: i });
            else ops.push({ type: "delete" });
        }
        return ops;
    }

    // dp[i][j] = length of the LCS of cur[i:] and ref[j:].
    const dp: Int32Array[] = new Array(n + 1);
    for (let i = 0; i <= n; i++) dp[i] = new Int32Array(m + 1);
    for (let i = n - 1; i >= 0; i--) {
        const row = dp[i];
        const nextRow = dp[i + 1];
        for (let j = m - 1; j >= 0; j--) {
            row[j] = cur[i] === ref[j] ? nextRow[j + 1] + 1 : Math.max(nextRow[j], row[j + 1]);
        }
    }

    const ops: LineOp[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (cur[i] === ref[j]) {
            ops.push({ type: "equal", curIndex: i });
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push({ type: "insert", curIndex: i });
            i++;
        } else {
            ops.push({ type: "delete" });
            j++;
        }
    }
    while (i < n) {
        ops.push({ type: "insert", curIndex: i });
        i++;
    }
    while (j < m) {
        ops.push({ type: "delete" });
        j++;
    }

    return ops;
}

/**
 * Compare a generated file against a reference copy and report changed lines that
 * fall outside the user regions. Used to catch edits that regeneration would undo.
 *
 * This used to compare `current` and `reference` line-by-line at the same index.
 * That breaks the moment a single line is inserted or deleted anywhere in the
 * file: every later line then sits at the "wrong" index and looks changed, even
 * though it is byte-for-byte identical -- and inserting a new line inside a user
 * region is exactly the thing this tool exists to allow, so that false-positive
 * storm would fire on completely ordinary use. Instead this aligns the two files
 * with a line-level LCS diff (see `diffLines`) and reports only lines that
 * actually differ.
 *
 * A deleted line has no line number of its own in `current` (it is not there).
 * Such lines are judged as a group with their surrounding insertions ("hunk"):
 * if an insertion in the same hunk already accounts for it (a same-line
 * substitution shows up as one delete + one insert), no separate report is
 * needed -- the insert's own editability check covers it. Only a net loss of
 * lines produces a synthetic "(line removed)" entry, anchored at the next
 * surviving line, and only when the whole hunk does not sit inside a single
 * user region.
 */
export function findRiskyEdits(
    current: string,
    reference: string,
    regions: UserCodeRegion[],
): RiskyEdit[] {
    const cur = toLines(current);
    const ref = toLines(reference);
    const ops = diffLines(cur, ref);
    const risky: RiskyEdit[] = [];

    let i = 0;
    let prevCurLine = 0; // 1-based line number of the most recent "equal" line
    while (i < ops.length) {
        const op = ops[i];
        if (op.type === "equal") {
            prevCurLine = op.curIndex + 1;
            i++;
            continue;
        }

        // Collect the whole run of consecutive insert/delete ops as one hunk. A
        // one-line substitution shows up as an adjacent delete+insert pair in
        // some order the LCS backtrack does not commit to; judging the run as a
        // unit avoids the result depending on that arbitrary tie-break.
        const hunkStart = i;
        let inserts = 0;
        let deletes = 0;
        while (i < ops.length && ops[i].type !== "equal") {
            if (ops[i].type === "insert") inserts++;
            else deletes++;
            i++;
        }
        // The hunk loop above only stops on "equal" or end-of-input, so the next
        // op (if any) is always "equal" -- never another insert/delete.
        const nextOp = i < ops.length ? ops[i] : null;
        const nextCurLine =
            nextOp && nextOp.type === "equal" ? nextOp.curIndex + 1 : cur.length + 1;

        for (let k = hunkStart; k < hunkStart + inserts + deletes; k++) {
            const hunkOp = ops[k];
            if (hunkOp.type !== "insert") continue;
            const line = hunkOp.curIndex + 1;
            if (!isLineEditable(regions, line)) {
                risky.push({ line, text: cur[hunkOp.curIndex] });
            }
        }

        const excessDeletes = deletes - inserts;
        if (excessDeletes > 0) {
            const containedInOneRegion = regions.some(
                (r) => r.startLine <= prevCurLine && nextCurLine <= r.endLine,
            );
            if (!containedInOneRegion) {
                risky.push({ line: nextCurLine, text: "(line removed)" });
            }
        }
    }

    return risky;
}
