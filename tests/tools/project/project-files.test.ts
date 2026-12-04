import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import { MODIFY_FILES_BODY } from "../../../src/scripts/project-files-script.js";
import * as modifyFiles from "../../../src/tools/project/csplus-modify-project-files.js";

/**
 * Only the guards are exercised here. Everything past them starts CS+, which
 * belongs in an integration run -- but the guards are exactly what stands
 * between a caller and a project file full of broken references, so they are
 * worth pinning without one.
 */
const handler = modifyFiles.createHandler(loadConfig());

let dir: string;
let project: string;

function text(result: CallToolResult): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-files-"));
    project = join(dir, "fake.mtpj");
    writeFileSync(project, "<Project/>", "utf-8");
    writeFileSync(join(dir, "mine.c"), "int x;\n", "utf-8");
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("csplus_modify_project_files guards", () => {
    it("rejects a project file that is not there", async () => {
        const result = await handler({ projectPath: join(dir, "nope.mtpj"), add: ["mine.c"] });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/not found/);
    });

    it("rejects a call with nothing to add or remove", async () => {
        const result = await handler({ projectPath: project });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/at least one path/);
    });

    it("refuses to add a file that does not exist on disk", async () => {
        // CS+ accepts the path and stores a reference that only fails at build
        // time, in a place far from the call that caused it.
        const result = await handler({ projectPath: project, add: ["ghost.c"] });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/do not exist/);
    });

    it.each([
        "r_cg_port.c",
        "r_main.c",
        "r_systeminit.c",
    ])("refuses to touch the generated file %s", async (name) => {
        writeFileSync(join(dir, name), "/* generated */\n", "utf-8");
        const result = await handler({ projectPath: project, add: [name] });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/Code Generator output files/);
    });

    it("refuses to remove a generated file too, not just add one", async () => {
        const result = await handler({ projectPath: project, remove: ["r_cg_port.c"] });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/Code Generator output files/);
    });

    it("names the offending files so the caller knows which ones", async () => {
        const result = await handler({
            projectPath: project,
            add: ["mine.c", "r_cg_port.c"],
        });
        expect(text(result)).toContain("r_cg_port.c");
        expect(text(result)).not.toContain("mine.c");
    });
});

describe("MODIFY_FILES_BODY", () => {
    it("removes before adding, so a move between categories ends up added", () => {
        expect(MODIFY_FILES_BODY.indexOf('ARGS["remove"]')).toBeLessThan(
            MODIFY_FILES_BODY.indexOf('ARGS["add"]'),
        );
    });

    it("saves only when something actually changed", () => {
        expect(MODIFY_FILES_BODY).toMatch(/if any\(\[r\["ok"\] for r in added\]\)/);
    });

    it("compares paths case-insensitively, as Windows does", () => {
        // Otherwise "C:\\p\\x.c" and "c:\\P\\x.c" look like two different files and
        // the duplicate check silently passes.
        expect(MODIFY_FILES_BODY).toContain("os.path.normcase");
    });
});
