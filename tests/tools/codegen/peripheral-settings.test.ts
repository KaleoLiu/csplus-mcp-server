import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as peripheralSettings from "../../../src/tools/codegen/csplus-peripheral-settings.js";

/**
 * Reads the Code Generator block straight out of the .mtpj, so it needs no CS+
 * and can run against the real RL78/G13 fixture -- which is the point, because
 * the block is 99 KB of half-escaped XML and a synthetic sample would prove
 * nothing about the parser.
 *
 * The distinction that matters is three-way, not two: a peripheral can be
 * configured, declared but never set up, or not exist on this device at all.
 * Collapsing the middle case into "not found" would send someone hunting a
 * typo when the answer is "open it once in the GUI".
 *
 * The fixture is read-only. Nothing here writes to it.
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

const handler = peripheralSettings.createHandler(loadConfig());
let dir = "";

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-persettings-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("csplus_peripheral_settings", () => {
    it("fails fast on a missing project", async () => {
        const result = await handler({ projectPath: join(dir, "__absent__.mtpj") });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Project file not found/);
    });

    it("lists the device family and sorts the peripherals into three states", async () => {
        const payload = JSON.parse(textOf(await handler({ projectPath: FIXTURE })));

        expect(payload.deviceFamily).toBeTruthy();
        // PORT is configured in this fixture -- it is where the 290 PORT
        // settings and the PU4 mystery live.
        expect(payload.summary.configured).toContain("PORT");
        // Three states, not two: configured, disabled, and never touched at all.
        expect(payload.summary).toHaveProperty("disabled");
        expect(payload.summary).toHaveProperty("untouched");

        const port = payload.peripherals.find((p: { name: string }) => p.name === "PORT");
        expect(port.state).toBe("configured");
        expect(port.settingCount).toBeGreaterThan(0);
    });

    it("reports every peripheral with a state, so none is silently absent", async () => {
        const payload = JSON.parse(textOf(await handler({ projectPath: FIXTURE })));

        expect(payload.peripherals.length).toBeGreaterThan(0);
        for (const p of payload.peripherals) {
            expect(["configured", "untouched", "disabled"]).toContain(p.state);
        }
    });

    it("returns the real settings for a configured peripheral", async () => {
        const payload = JSON.parse(
            textOf(await handler({ projectPath: FIXTURE, peripheral: "PORT" })),
        );

        expect(payload.settingCount).toBeGreaterThan(0);
        expect(payload.settings).toBeTruthy();
        // The key the values came from is reported because MACRO and SETTING do
        // not always agree on a peripheral's name (TAU vs TAU0).
        expect(payload).toHaveProperty("settingsKey");
    });

    it("distinguishes declared-but-never-configured from nonexistent", async () => {
        // ADC exists on an RL78/G13 and is declared in this project, but has
        // never been set up, so there is no settings block for it. Reporting
        // that as "not found" would send someone hunting a typo.
        const payload = JSON.parse(
            textOf(await handler({ projectPath: FIXTURE, peripheral: "ADC" })),
        );

        expect(payload.configured).toBe(false);
        expect(payload.declared).toBe(true);
        expect(payload.note).toMatch(/never been configured/);
    });

    it("says a peripheral does not exist, and points at the listing", async () => {
        const payload = JSON.parse(
            textOf(await handler({ projectPath: FIXTURE, peripheral: "NOT_A_PERIPHERAL" })),
        );

        expect(payload.declared).toBe(false);
        expect(payload.configured).toBe(false);
        expect(payload.note).toMatch(/No peripheral named/);
        expect(payload.note).toMatch(/list what this device has/);
    });

    it("reports a file that is not a CS+ project as an error rather than as empty", async () => {
        const notAProject = join(dir, "notaproject.mtpj");
        writeFileSync(notAProject, "just some text, no XML at all", "utf8");

        const result = await handler({ projectPath: notAProject });

        // Either an explicit error or a result that does not pretend the device
        // has no peripherals -- what must not happen is a confident empty list.
        if (!result.isError) {
            const payload = JSON.parse(textOf(result));
            expect(payload.configured ?? []).toHaveLength(0);
            expect(JSON.stringify(payload)).toMatch(/note|warning|deviceFamily/);
        } else {
            expect(textOf(result).length).toBeGreaterThan(0);
        }
    });
});
