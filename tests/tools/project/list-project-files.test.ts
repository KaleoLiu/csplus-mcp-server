import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import { ScriptRunner } from "../../../src/core/script-runner.js";
import * as listFiles from "../../../src/tools/project/csplus-list-project-files.js";

/**
 * This is the tool that answers the most-repeated trap in the repository: a `.c`
 * sitting in the folder is not a `.c` in the build. It reports what the project
 * actually registers, which is the only thing that gets compiled.
 *
 * The other half is `missing` -- files the project registers that are not on
 * disk. Those do not fail at edit time, only at build time, so the tool has to
 * say something about them rather than list them silently.
 */

const handler = listFiles.createHandler(loadConfig());
let dir = "";
let project = "";

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

function stubScript(data: unknown, ok = true) {
    return vi.spyOn(ScriptRunner.prototype, "run").mockResolvedValue({
        ok,
        data,
        error: ok ? null : "IronPython traceback",
        durationMs: 5300,
        // biome-ignore lint/suspicious/noExplicitAny: the runner's result type is generic
    } as any);
}

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-listfiles-"));
    project = join(dir, "proj.mtpj");
    writeFileSync(project, "<xml/>", "utf8");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

describe("csplus_list_project_files", () => {
    it("fails fast on a missing project, without starting CS+", async () => {
        const spy = stubScript({});

        const result = await handler({ projectPath: join(dir, "__absent__.mtpj") });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Project file not found/);
        expect(spy).not.toHaveBeenCalled();
    });

    it("groups the registered files by kind", async () => {
        stubScript({
            projectDir: dir,
            // iodefine.h is a header but not Code Generator output, so it stays
            // in "header"; anything matching r_cg_* would be "generated".
            files: ["function.c", "iodefine.h", "cstart.asm", "readme.txt"],
            missing: [],
        });

        const payload = JSON.parse(textOf(await handler({ projectPath: project })));

        expect(payload.fileCount).toBe(4);
        expect(payload.byKind.source).toEqual(["function.c"]);
        expect(payload.byKind.header).toEqual(["iodefine.h"]);
        expect(payload.byKind.assembly).toEqual(["cstart.asm"]);
        expect(payload.byKind.other).toEqual(["readme.txt"]);
    });

    it("separates the Code Generator output from code you may edit", async () => {
        // The grouping is by how a file is treated, not by its extension:
        // r_main.c and r_cg_* are regenerated, so an edit outside the markers
        // is lost. Calling them plain "source" would hide that.
        stubScript({
            projectDir: dir,
            files: ["function.c", "r_cg_port.c", "r_main.c", "r_systeminit.c"],
            missing: [],
        });

        const payload = JSON.parse(textOf(await handler({ projectPath: project })));

        expect(payload.byKind.source).toEqual(["function.c"]);
        expect(payload.byKind.generated).toEqual(["r_cg_port.c", "r_main.c", "r_systeminit.c"]);
    });

    it("reports the project directory and how long CS+ took", async () => {
        stubScript({ projectDir: dir, files: ["r_main.c"], missing: [] });

        const payload = JSON.parse(textOf(await handler({ projectPath: project })));

        expect(payload.projectDir).toBe(dir);
        expect(payload.durationMs).toBe(5300);
    });

    it("explains registered-but-absent files instead of just listing them", async () => {
        stubScript({
            projectDir: dir,
            files: ["r_main.c"],
            missing: ["deleted.c", "moved.c"],
        });

        const payload = JSON.parse(textOf(await handler({ projectPath: project })));

        expect(payload.missing).toEqual(["deleted.c", "moved.c"]);
        expect(payload.note).toMatch(/2 file\(s\) are registered in the project but not on disk/);
        expect(payload.note).toMatch(/csplus_modify_project_files/);
    });

    it("adds no note when nothing is missing", async () => {
        stubScript({ projectDir: dir, files: ["r_main.c"], missing: [] });

        const payload = JSON.parse(textOf(await handler({ projectPath: project })));

        expect(payload.note).toBeUndefined();
    });

    it("does not list a file that is on disk but unregistered", async () => {
        // fixtures/sample-project/main.c is the live example: in the folder, not
        // in the .mtpj, and never compiled. The tool reports the project's view,
        // so an unregistered file simply is not there.
        stubScript({ projectDir: dir, files: ["r_main.c"], missing: [] });

        const payload = JSON.parse(textOf(await handler({ projectPath: project })));

        expect(JSON.stringify(payload)).not.toMatch(/"main\.c"/);
    });

    it("surfaces a script failure rather than reporting zero files", async () => {
        stubScript(null, false);

        const result = await handler({ projectPath: project });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/CS\+ script failed/);
        expect(textOf(result)).toMatch(/IronPython traceback/);
    });
});
