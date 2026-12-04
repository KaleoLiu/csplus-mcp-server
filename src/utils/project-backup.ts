import { copyFileSync, existsSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { logger } from "./logger.js";

/**
 * Copy a project's files aside before CS+ writes to them.
 *
 * `project.Save()` rewrites more than the .mtpj. Measured on CS+ 9.16 against the
 * pristine RL78/G13 sample: saving shrank the sibling .rcpe from 149,860 to 4,699
 * bytes and dropped its entire <CodeGeneratorData> block. Backing up only the
 * .mtpj would therefore leave that loss unrecoverable, so every project-owned file
 * next to it is copied.
 */

/**
 * Files CS+ may rewrite when a project is saved.
 *
 * The user debug data is named "<stem>.<username>.mtud" rather than "<stem>.mtud",
 * so the directory is scanned instead of assembling names from the extension list.
 */
const PROJECT_EXTENSIONS = ["mtpj", "mtsp", "rcpe", "mtud"];

export interface BackupResult {
    files: string[];
    /** Files that could not be copied, keyed by source path. */
    errors: Record<string, string>;
}

/**
 * Back up the project file and its siblings.
 * Returns the copies made; an empty list means nothing was backed up.
 */
export function backupProjectFile(projectPath: string, stamp: string): BackupResult {
    const result: BackupResult = { files: [], errors: {} };
    if (!existsSync(projectPath)) return result;

    const dir = dirname(projectPath);
    const stem = basename(projectPath, extname(projectPath));
    // "<stem>.mtpj", "<stem>.rcpe", "<stem>.user.mtud", ...
    const owned = new RegExp(
        `^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\..+)?\\.(${PROJECT_EXTENSIONS.join("|")})$`,
        "i",
    );

    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch (err) {
        result.errors[dir] = err instanceof Error ? err.message : String(err);
        return result;
    }

    for (const name of entries) {
        if (!owned.test(name)) continue;

        const source = join(dir, name);
        const target = `${source}.${stamp}.bak`;
        try {
            copyFileSync(source, target);
            result.files.push(target);
        } catch (err) {
            result.errors[source] = err instanceof Error ? err.message : String(err);
        }
    }

    logger.debug("Project files backed up", { projectPath, copies: result.files.length });
    return result;
}

/**
 * Copy the Code Generator's output files aside before regenerating.
 *
 * Regeneration rewrites every one of them. In Merge mode the text between the
 * user-code markers survives, but nothing outside them does -- and in Overwrite
 * mode not even that. These copies are the only way back.
 *
 * Kept separate from {@link backupProjectFile}: that one guards the project
 * metadata CS+ rewrites on Save, this one guards source code.
 */
export function backupGeneratedSources(
    sourceDir: string,
    stamp: string,
    matches: (name: string) => boolean,
): BackupResult {
    const result: BackupResult = { files: [], errors: {} };

    let entries: string[];
    try {
        entries = readdirSync(sourceDir);
    } catch (err) {
        result.errors[sourceDir] = err instanceof Error ? err.message : String(err);
        return result;
    }

    for (const name of entries) {
        if (!matches(name)) continue;
        const source = join(sourceDir, name);
        const target = `${source}.${stamp}.bak`;
        try {
            copyFileSync(source, target);
            result.files.push(target);
        } catch (err) {
            result.errors[source] = err instanceof Error ? err.message : String(err);
        }
    }

    logger.debug("Generated sources backed up", { sourceDir, copies: result.files.length });
    return result;
}

/** Filesystem-safe timestamp, e.g. "20260804-161530". */
export function backupStamp(now: Date = new Date()): string {
    const p = (n: number, w = 2) => String(n).padStart(w, "0");
    return (
        `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
        `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
    );
}
