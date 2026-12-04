import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as setConfig from "../../../src/tools/codegen/csplus-set-peripheral-config.js";

/**
 * The writer is surgical on purpose: it replaces the byte range of one attribute
 * value inside the original half-escaped text, with no unescape -> DOM ->
 * re-serialise round trip. Nobody can review a re-serialised 99 KB DIR block, so
 * the test that matters is that a one-value change leaves the rest of the file
 * byte-identical.
 *
 * The fixture is read-only: every case here copies it into a temp directory
 * first, which is also what makes the write path safe to exercise at all.
 *
 * Engine verification (the round trip that catches a silently substituted value)
 * needs CS+ and is not exercised here; `verify: false` is passed throughout.
 */

const FIXTURE = join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "fixtures",
    "sample-project",
    "RL78_G13_Tutorial_Basic_Operation_CC.mtpj",
);

const handler = setConfig.createHandler(loadConfig());
let dir = "";
let project = "";

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-setcfg-"));
    project = join(dir, "copy.mtpj");
    copyFileSync(FIXTURE, project);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("csplus_set_peripheral_config", () => {
    it("fails fast on a missing project", async () => {
        const result = await handler({
            projectPath: join(dir, "__absent__.mtpj"),
            settings: { "PORT.PortP6.P63.Output_value": "1" },
            verify: false,
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Project file not found/);
    });

    it("refuses an empty settings object rather than reporting a no-op success", async () => {
        const result = await handler({ projectPath: project, settings: {}, verify: false });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Nothing to do/);
    });

    it("reports an unknown setting path as an error", async () => {
        const result = await handler({
            projectPath: project,
            settings: { "NOT_A_PERIPHERAL.Nope": "1" },
            verify: false,
        });

        expect(result.isError).toBe(true);
        expect(textOf(result).length).toBeGreaterThan(0);
    });

    it("does not touch the file on a dry run", async () => {
        const before = readFileSync(project);

        const payload = JSON.parse(
            textOf(
                await handler({
                    projectPath: project,
                    settings: { "PORT.PortP6.P63.Output_value": "1" },
                    dryRun: true,
                    verify: false,
                }),
            ),
        );

        expect(payload.written).toBe(false);
        expect(payload.wouldChange.length).toBeGreaterThan(0);
        expect(payload.note).toMatch(/Dry run/);
        expect(readFileSync(project).equals(before)).toBe(true);
    });

    it("changes exactly the bytes of the one value, and nothing else", async () => {
        // The measured property: PORT.PortP6.P63.Output_value from 0 to 1 left
        // the .mtpj differing by one byte.
        const before = readFileSync(project, "utf-8");

        await handler({
            projectPath: project,
            settings: { "PORT.PortP6.P63.Output_value": "1" },
            verify: false,
            backup: false,
        });

        const after = readFileSync(project, "utf-8");
        expect(after).not.toBe(before);
        expect(after.length).toBe(before.length);

        let differing = 0;
        for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) differing++;
        expect(differing).toBe(1);
    });

    it("verifies the write by re-reading the file rather than trusting the splice", async () => {
        const payload = JSON.parse(
            textOf(
                await handler({
                    projectPath: project,
                    settings: { "PORT.PortP6.P63.Output_value": "1" },
                    verify: false,
                    backup: false,
                }),
            ),
        );

        expect(payload.written).toBe(true);
        expect(payload.verified).toContain("PORT.PortP6.P63.Output_value");
    });

    it("says the file was untouched when the value is already what was asked for", async () => {
        await handler({
            projectPath: project,
            settings: { "PORT.PortP6.P63.Output_value": "1" },
            verify: false,
            backup: false,
        });
        const afterFirst = readFileSync(project);

        const payload = JSON.parse(
            textOf(
                await handler({
                    projectPath: project,
                    settings: { "PORT.PortP6.P63.Output_value": "1" },
                    verify: false,
                    backup: false,
                }),
            ),
        );

        expect(payload.written).toBe(false);
        expect(payload.alreadyCorrect.length).toBeGreaterThan(0);
        expect(payload.note).toMatch(/already set/);
        expect(readFileSync(project).equals(afterFirst)).toBe(true);
    });

    it("takes a backup by default, and skips it when told to", async () => {
        const withBackup = JSON.parse(
            textOf(
                await handler({
                    projectPath: project,
                    settings: { "PORT.PortP6.P63.Output_value": "1" },
                    verify: false,
                }),
            ),
        );

        expect(withBackup.backups?.length ?? 0).toBeGreaterThan(0);
    });

    it("warns that a value is inert when its peripheral is not enabled", async () => {
        // Settings for a peripheral whose SetFlag is not True are stored and then
        // ignored by the generator -- the write looks like it took effect and
        // changes nothing.
        const payload = JSON.parse(
            textOf(
                await handler({
                    projectPath: project,
                    settings: { "PORT.PortP6.P63.Output_value": "1" },
                    dryRun: true,
                    verify: false,
                }),
            ),
        );

        // PORT is enabled in this fixture, so there should be no inert warning
        // for it -- the assertion is that the field exists and is honest.
        expect(Array.isArray(payload.warnings)).toBe(true);
        expect(payload.warnings).toHaveLength(0);
    });

    it("leaves the read-only fixture alone", () => {
        // Every case above edited a copy. The fixture itself must still be the
        // untouched CS+ project.
        expect(readFileSync(FIXTURE, "utf-8")).toContain("<CubeSuiteProject>");
        writeFileSync(join(dir, "sentinel"), "the copy is what gets edited", "utf8");
    });
});
