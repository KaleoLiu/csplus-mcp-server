/**
 * Scripts for the CS+ project file list.
 *
 * CLAUDE.md tells anyone who needs more than a few lines of code to put it in
 * their own `.c` file rather than in a Code Generator output -- but a file that
 * is not in the project is not compiled, and until now there was no way to add
 * one without the GUI. `project.File` in the CS+ Python facade is that way:
 *
 *     Boolean Add(String fileName)              Boolean Add(String fileName, String category)
 *     Boolean Remove(String fileName)           Boolean Exists(String fileName)
 *     List    Information()                     List    Information(String projectPath)
 *
 * The booleans are real -- unlike the process exit code, which is always 0.
 * `Information()` returns absolute paths as plain strings.
 */

export interface ProjectFileListing {
    files: string[];
    /** Files listed in the project that are not on disk. */
    missing: string[];
    projectDir: string;
}

export const LIST_FILES_BODY = `
import os

files = [str(f) for f in project.File.Information()]
prj_dir = os.path.dirname(str(project.Path))
return {
    "files": files,
    "missing": [f for f in files if not os.path.isfile(f)],
    "projectDir": prj_dir,
}
`;

export interface ProjectFileChange {
    path: string;
    ok: boolean;
    /** Why nothing happened: already present, not present, missing on disk. */
    note?: string;
}

export interface ModifyFilesResult {
    added: ProjectFileChange[];
    removed: ProjectFileChange[];
    saved: boolean | null;
    before: string[];
    after: string[];
    error?: string;
}

/**
 * Add and remove project files, then save.
 *
 * Removals run first so that a call which both removes and re-adds the same path
 * -- the way to move a file between categories -- ends with it added.
 *
 * A file that is already in the project is reported rather than added twice:
 * CS+ accepts the duplicate call and the second entry is invisible in the GUI
 * but real in the .mtpj.
 */
export const MODIFY_FILES_BODY = `
import os

def norm(p):
    return os.path.normcase(os.path.abspath(str(p)))

before = [str(f) for f in project.File.Information()]
present = set([norm(f) for f in before])

removed = []
for path in ARGS["remove"]:
    rec = {"path": path, "ok": False}
    if norm(path) not in present:
        rec["note"] = "not in the project; nothing to remove"
    else:
        try:
            rec["ok"] = bool(project.File.Remove(path))
            if rec["ok"]:
                present.discard(norm(path))
            else:
                rec["note"] = "CS+ refused the removal"
        except Exception:
            rec["note"] = traceback.format_exc().splitlines()[-1]
    removed.append(rec)

added = []
for path in ARGS["add"]:
    rec = {"path": path, "ok": False}
    if not os.path.isfile(path):
        rec["note"] = "no such file on disk; CS+ would store a broken reference"
    elif norm(path) in present:
        rec["note"] = "already in the project"
    else:
        try:
            category = ARGS.get("category")
            if category:
                rec["ok"] = bool(project.File.Add(path, category))
            else:
                rec["ok"] = bool(project.File.Add(path))
            if rec["ok"]:
                present.add(norm(path))
            else:
                rec["note"] = "CS+ refused the addition"
        except Exception:
            rec["note"] = traceback.format_exc().splitlines()[-1]
    added.append(rec)

saved = None
if any([r["ok"] for r in added]) or any([r["ok"] for r in removed]):
    try:
        saved = bool(project.Save())
    except Exception:
        saved = False

return {
    "added": added,
    "removed": removed,
    "saved": saved,
    "before": before,
    "after": [str(f) for f in project.File.Information()],
}
`;
