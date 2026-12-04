import { CODEGEN_BOOTSTRAP } from "./codegen-script.js";

/**
 * Creating a project through `project.Create`.
 *
 * CS+ will not run a script without opening a project first -- `/ps` with no
 * project argument is rejected outright with "Specify valid project file
 * (E0218006)". So creating one requires an existing project to host the call.
 * That host is opened read-only in effect: nothing here saves it.
 *
 * Two names are easy to get wrong and fail unhelpfully. The compiler enum member
 * for CC-RL is `CC_RL`, not `CCRL`. And `ProjectKind` has no Code Generator
 * option at all -- Application, Library, DebugOnly, Empty, CppApplication and the
 * RI series are the whole list. Code Generator is a checkbox in the GUI's new
 * project dialog with no scripting equivalent, so a project made here can be
 * queried, configured and built, but not driven by csplus_generate_code.
 */

export interface CreatedProject {
    createReturn: string | null;
    saved: boolean | string;
    /** Projects CS+ now has open -- the main one, then any subprojects. */
    openProjects: string[];
    /** The family as CS+ words it, e.g. "RL78/G14 (ROM:16KB)". */
    nickname: string | null;
    files: string[];
    error: string | null;
}

export const CREATE_PROJECT_BODY = `
out = {"createReturn": None, "saved": False, "openProjects": [],
       "files": [], "nickname": None, "error": None}

try:
    created = project.Create(
        ARGS["path"],
        MicomType.RL78,
        ARGS["device"],
        getattr(ProjectKind, ARGS["kind"]),
        getattr(Compiler, ARGS["compiler"]),
        False)
    out["createReturn"] = str(created)
except Exception, e:
    out["error"] = "%s" % e
    return out

# Create builds the project in memory; without this the .mtpj may not be on disk.
try:
    project.Save()
    out["saved"] = True
except Exception, e:
    out["saved"] = "error: %s" % e

# project.Information() is a list of the open project files -- main project
# first, then subprojects. Not, despite the name, a description of one project;
# there is no DeviceName on it.
try:
    for p in project.Information():
        out["openProjects"].append(str(p))
except Exception, e:
    out["openProjects"] = ["(could not list projects: %s)" % e]

# The family as CS+ words it -- "RL78/G14 (ROM:16KB)". Needed by anything that
# has to name the family, which cannot be derived from the part number: CS+
# keeps that mapping inside a DLL.
try:
    out["nickname"] = str(project.Nickname)
except Exception, e:
    out["nickname"] = None

# CS+ adds startup and device files of its own; listing them shows what a
# freshly created project actually contains.
try:
    for f in project.File.Information():
        out["files"].append(str(f))
except Exception, e:
    out["files"] = ["(could not list files: %s)" % e]

return out
`;

export interface AttachCodeGeneratorResult {
    attached: boolean;
    hadPayloadBefore: boolean;
    hasPayloadAfter: boolean;
    treeChars: number;
    error: string | null;
}

export interface DeviceListResult {
    devices: string[];
    error: string | null;
}

/**
 * The devices CS+ will actually accept for a new project.
 *
 * Not the same as the device files on disk, and the difference is not academic:
 * RL78/G16 ships three .DVF files and is absent from this list, so creating a
 * G16 project succeeds silently and writes nothing. Counting files answers a
 * different question from the one anybody is asking.
 *
 * Two traps in five lines of IronPython here:
 *
 *   - `GetDeviceNameList` DISPLAYS its list rather than returning one -- the
 *     manual's own word -- so there is no return value to take.
 *   - and it writes to the .NET Console, not Python's `sys.stdout`. Redirecting
 *     the obvious one captures nothing at all and looks like an empty list.
 */
export const LIST_DEVICES_BODY = `
from System.IO import StringWriter
from System import Console

out = {"devices": [], "error": None}

captured = StringWriter()
previous = Console.Out
Console.SetOut(captured)
try:
    project.GetDeviceNameList(MicomType.RL78)
except Exception, e:
    out["error"] = "%s" % e
finally:
    Console.SetOut(previous)

seen = {}
for line in captured.ToString().splitlines():
    name = line.strip()
    # Device names are a single bare token; anything with a space is prose.
    if name and name[0] == "R" and " " not in name and not seen.has_key(name):
        seen[name] = True
        out["devices"].append(name)

return out
`;

/**
 * Give a plain project a Code Generator configuration, with no GUI involved.
 *
 * The received answer was that this could not be done: ProjectKind has no Code
 * Generator member, and the checkbox in the new-project dialog has no scripting
 * equivalent. Both are true and neither is the whole story. CodePartManager
 * already returns a CodePartTool for a plain project -- the tool is attached and
 * merely has no data -- and ProjectCreated is the hook the GUI fires when the box
 * is ticked. It is protected, so it goes through reflection, exactly as
 * CodePartManager.Load already does in the generation bootstrap.
 *
 * Measured 2026-08-14: one call, then a save, and the project gains both
 * <CodePartToolManager> and a 161KB <CodeGenerator> tree the engine built
 * itself. The result reads settings, accepts an enable, generates drivers and
 * passes the safety gate.
 *
 * Grafting a tree out of another project works too, and was how this was first
 * proved, but it is strictly worse: it needs a donor per family and it carries
 * the donor's fixed pin assignment with it.
 */
export const ATTACH_CODE_GENERATOR_BODY = `${CODEGEN_BOOTSTRAP}

out = {"attached": False, "hadPayloadBefore": False, "hasPayloadAfter": False,
       "treeChars": 0, "error": None}

try:
    prj = ProjectManager.Instance.CurrentProject
    mgr = CodePartManager.Instance
    out["hadPayloadBefore"] = mgr.GetTool(prj) is not None and False

    # Protected, so reflection -- the same route CodePartManager.Load takes.
    method = clr.GetClrType(CodePartManager).GetMethod(
        "ProjectCreated",
        System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance
        | System.Reflection.BindingFlags.Public,
        None,
        System.Array[System.Type]([prj.GetType()]),
        None)
    if method is None:
        out["error"] = "CodePartManager.ProjectCreated not found"
        return out

    method.Invoke(mgr, System.Array[System.Object]([prj]))
    project.Save()
    out["attached"] = True
except Exception, e:
    out["error"] = "%s" % e

return out
`;
