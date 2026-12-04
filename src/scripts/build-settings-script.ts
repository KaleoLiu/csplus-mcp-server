/**
 * IronPython 2.7 snippets for reading and writing CS+ build settings.
 *
 * The `build.*` properties act on the project's ACTIVE build mode, so callers that
 * care about a specific mode must switch to it first with build.ChangeBuildMode.
 *
 * Every property is read through a helper that swallows errors: the set of
 * properties CS+ exposes depends on the tool chain, and a property missing for
 * CC-RL must not abort the whole script.
 */

/** Defines `_get`, `_getlist` and `_snapshot()` for use by the bodies below. */
const PRELUDE = `
def _get(fn):
    try:
        return fn()
    except:
        return None

def _getlist(fn):
    try:
        v = fn()
        return [str(x) for x in v] if v is not None else []
    except:
        return []

def _snapshot():
    return {
        "buildMode": _get(lambda: str(build.Common.BuildMode)) if hasattr(build.Common, "BuildMode") else None,
        "compile": {
            "includePaths": _getlist(lambda: build.Compile.IncludePath),
            "macros": _getlist(lambda: build.Compile.Macro),
            "additionalOptions": _get(lambda: str(build.Compile.AdditionalOptions)),
            "floatType": _get(lambda: str(build.Compile.FloatType)),
            "outputListFile": _get(lambda: bool(build.Compile.OutputListFile)),
        },
        "link": {
            "libraryFiles": _getlist(lambda: build.Link.LibraryFile),
            "additionalOptions": _get(lambda: str(build.Link.AdditionalOptions)),
            "outputFolder": _get(lambda: str(build.Link.OutputFolder)),
            "sectionStartAddress": _getlist(lambda: build.Link.SectionStartAddress),
        },
        "common": {
            "dataEndian": _get(lambda: str(build.Common.DataEndian)),
            "intermediateFileOutputFolder": _get(lambda: str(build.Common.IntermediateFileOutputFolder)),
        },
        "hexOutputFolder": _get(lambda: str(build.HexOutput.OutputFolder)),
        "buildToolVersion": _get(lambda: str(build.Version)),
    }
`;

/** Read-only snapshot of the active build mode's settings. */
export const READ_SETTINGS_BODY = `${PRELUDE}
if ARGS.get("buildMode"):
    build.ChangeBuildMode(ARGS["buildMode"])

return {"settings": _snapshot()}
`;

/**
 * Apply list add/remove operations, then save the project.
 *
 * Additions are idempotent and removals of absent entries are ignored, so the same
 * call can be repeated safely. The before/after snapshots let the caller show a
 * diff and confirm CS+ actually accepted the change.
 */
export const MODIFY_SETTINGS_BODY = `${PRELUDE}
def _apply(current, add, remove):
    out = list(current)
    for item in remove or []:
        while item in out:
            out.remove(item)
    for item in add or []:
        if item not in out:
            out.append(item)
    return out

if ARGS.get("buildMode"):
    if not build.ChangeBuildMode(ARGS["buildMode"]):
        return {"error": "Could not change to build mode: " + str(ARGS["buildMode"])}

before = _snapshot()
changed = []

inc = _apply(before["compile"]["includePaths"],
             ARGS.get("addIncludePaths"), ARGS.get("removeIncludePaths"))
if inc != before["compile"]["includePaths"]:
    build.Compile.IncludePath = inc
    changed.append("compile.includePaths")

mac = _apply(before["compile"]["macros"],
             ARGS.get("addDefines"), ARGS.get("removeDefines"))
if mac != before["compile"]["macros"]:
    build.Compile.Macro = mac
    changed.append("compile.macros")

lib = _apply(before["link"]["libraryFiles"],
             ARGS.get("addLibraryFiles"), ARGS.get("removeLibraryFiles"))
if lib != before["link"]["libraryFiles"]:
    build.Link.LibraryFile = lib
    changed.append("link.libraryFiles")

if ARGS.get("compileAdditionalOptions") is not None:
    build.Compile.AdditionalOptions = ARGS["compileAdditionalOptions"]
    changed.append("compile.additionalOptions")

if ARGS.get("linkAdditionalOptions") is not None:
    build.Link.AdditionalOptions = ARGS["linkAdditionalOptions"]
    changed.append("link.additionalOptions")

saved = None
if changed:
    saved = bool(project.Save())

return {"before": before, "after": _snapshot(), "changed": changed, "saved": saved}
`;

/** Switch the active build mode, creating it from DefaultBuild when absent. */
export const CHANGE_BUILD_MODE_BODY = `
ok = bool(build.ChangeBuildMode(ARGS["buildMode"]))
saved = bool(project.Save()) if ok else False
return {"changed": ok, "saved": saved, "buildMode": ARGS["buildMode"]}
`;
