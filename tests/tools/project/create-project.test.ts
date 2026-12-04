import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import { ScriptRunner } from "../../../src/core/script-runner.js";
import * as createProject from "../../../src/tools/project/csplus-create-project.js";

/**
 * The guards here exist because CS+ reporting success and a project existing are
 * separate claims, and they come apart. Measured: creating with device
 * "NOT_A_PART" raised nothing, saved without complaint, and wrote no project
 * anywhere. Returned as a result carrying a warning field, that reads as success
 * to any caller -- callers check isError -- so the absence of the file has to be
 * an error.
 *
 * The three fail-fast checks run before CS+ is started at all, which is what
 * makes them testable without it.
 */

const handler = createProject.createHandler(loadConfig());
let dir = "";
let host = "";

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-create-"));
    host = join(dir, "host.mtpj");
    writeFileSync(host, "<xml/>", "utf8");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

/** Stub the script channel; nothing starts CS+. */
function stubScript(data: unknown, ok = true) {
    return vi.spyOn(ScriptRunner.prototype, "run").mockResolvedValue({
        ok,
        data,
        error: ok ? null : "traceback",
        durationMs: 42,
        // biome-ignore lint/suspicious/noExplicitAny: the runner's result type is generic
    } as any);
}

describe("csplus_create_project", () => {
    it("refuses a relative path before starting CS+", async () => {
        const spy = stubScript({});

        const result = await handler({
            path: "relative/new.mtpj",
            device: "R5F100LE",
            hostProject: host,
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/must be absolute/);
        expect(spy).not.toHaveBeenCalled();
    });

    it("explains why a host project is needed when it is missing", async () => {
        const spy = stubScript({});

        const result = await handler({
            path: join(dir, "new.mtpj"),
            device: "R5F100LE",
            hostProject: join(dir, "__absent__.mtpj"),
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/CS\+ cannot run a script without opening a project/);
        expect(textOf(result)).toMatch(/neither modified nor saved/);
        expect(spy).not.toHaveBeenCalled();
    });

    it("refuses to create over an existing project", async () => {
        const spy = stubScript({});

        const result = await handler({ path: host, device: "R5F100LE", hostProject: host });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/already exists/);
        expect(spy).not.toHaveBeenCalled();
    });

    it("reports an error when CS+ raised one", async () => {
        stubScript({ error: "Device not found", files: [], openProjects: [], saved: false });

        const result = await handler({
            path: join(dir, "new.mtpj"),
            device: "NOT_A_PART",
            hostProject: host,
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/CS\+ would not create the project/);
        expect(textOf(result)).toMatch(/CC_RL, with the underscore/);
    });

    it("is an error when CS+ says nothing but writes no project", async () => {
        // The measured case. A result-with-a-warning would read as success.
        stubScript({ error: null, files: [], openProjects: ["host"], saved: true });

        const result = await handler({
            path: join(dir, "never-written.mtpj"),
            device: "NOT_A_PART",
            hostProject: host,
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/raised no error, but no project was written/);
        expect(textOf(result)).toMatch(/does not reject an unknown one/);
    });

    it("reports the created project, and warns that Code Generator is absent", async () => {
        const created = join(dir, "made.mtpj");
        // The file must NOT exist beforehand (that is the "already exists"
        // guard) and must exist afterwards, so the stub writes it the way CS+
        // would.
        vi.spyOn(ScriptRunner.prototype, "run").mockImplementation(async () => {
            writeFileSync(created, "<xml/>", "utf8");
            return {
                ok: true,
                data: { error: null, files: ["main.c"], openProjects: ["made"], saved: true },
                error: null,
                durationMs: 42,
                // biome-ignore lint/suspicious/noExplicitAny: the runner's result type is generic
            } as any;
        });

        const result = await handler({
            path: created,
            device: "R5F100LE",
            hostProject: host,
        });

        expect(result.isError).toBeFalsy();
        const payload = JSON.parse(textOf(result));
        expect(payload.onDisk).toBe(true);
        expect(payload.device).toBe("R5F100LE");
        expect(payload.compiler).toBe("CC_RL");
        expect(payload.openProjects).toEqual(["made"]);
        /* The point of the note is that the peripheral tools will not work on
           this project, and how to get one where they do. The wording changed
           when withCodeGenerator arrived; the warning has to survive that. */
        expect(payload.note).toMatch(/without Code Generator/);
        expect(payload.note).toMatch(/withCodeGenerator/);
        expect(payload.codeGenerator).toBeUndefined();
    });

    it("surfaces a script failure rather than treating it as an empty result", async () => {
        stubScript(null, false);

        const result = await handler({
            path: join(dir, "another.mtpj"),
            device: "R5F100LE",
            hostProject: host,
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/CS\+ script failed/);
    });
});
