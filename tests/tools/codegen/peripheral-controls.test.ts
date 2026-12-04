import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import {
    READ_CONTROLS_BODY,
    SET_CONTROLS_BODY,
} from "../../../src/scripts/peripheral-controls-script.js";
import * as readControls from "../../../src/tools/codegen/csplus-peripheral-controls.js";
import * as setControl from "../../../src/tools/codegen/csplus-set-peripheral-control.js";

/**
 * What can be checked without CS+: the guards, and the script bodies' shape.
 *
 * The behaviour these tools exist for -- finding a control by capability rather
 * than by type name, and selecting a list item by its text -- needs a real
 * installation, so it is measured in tools/device-survey rather than here.
 */
const read = readControls.createHandler(loadConfig());
const write = setControl.createHandler(loadConfig());

function text(result: CallToolResult): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

let dir: string;

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-controls-test-"));
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("reading a peripheral's controls", () => {
    it("refuses a project that is not there, rather than starting CS+", async () => {
        const result = await read({ projectPath: join(dir, "absent.mtpj") });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain("Project file not found");
    });

    it("looks for controls by capability, not by stock WinForms type name", () => {
        // The bug this exists to prevent: matching ComboBox / RadioButton /
        // CheckBox by name reports every Renesas control as absent, which is how
        // Serial and TAU were recorded as having no interface at all.
        expect(READ_CONTROLS_BODY).toContain("ctrl.Items.Count");
        expect(READ_CONTROLS_BODY).toContain("ctrl.Checked");
        expect(READ_CONTROLS_BODY).not.toMatch(/GetType\(\)\.Name\) == "ComboBox"/);
    });

    it("indexes controls that share a name, since one channel each is normal", () => {
        expect(READ_CONTROLS_BODY).toContain('"index": index');
    });
});

describe("setting a control", () => {
    it("refuses a project that is not there", async () => {
        const result = await write({
            projectPath: join(dir, "absent.mtpj"),
            peripheral: "Serial",
            controls: [{ control: "cmbChannel", value: "UART0" }],
        });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain("Project file not found");
    });

    it("matches a list item by its text, never by position", () => {
        // A stored list setting is an index, and the same index means a
        // different item on a different part: Source = 26 is "Timer RG compare
        // match B" on an R5F104AA and "Timer RD compare match A0" on an
        // R5F104PL. Selecting by text is what survives a change of device.
        expect(SET_CONTROLS_BODY).toContain("items[i].strip() == str(value).strip()");
        expect(SET_CONTROLS_BODY).toContain('"no item reads %s" % value');
    });

    it("reports the items it would have accepted when a value is refused", () => {
        expect(SET_CONTROLS_BODY).toContain('"offered": items');
    });

    it("clears the other radio in a pair before saving", () => {
        // WinForms enforces mutual exclusion only once a control has a window
        // handle, and a headless one never gets one -- so both ends stay checked
        // and SaveSetting throws a duplicate key.
        expect(SET_CONTROLS_BODY).toContain("_clear_siblings");
        expect(SET_CONTROLS_BODY).toContain("sib.Checked = False");
    });

    it("persists through SaveSetting, SaveModule and the project save together", () => {
        // Any one of the three missing leaves the change in memory only.
        expect(SET_CONTROLS_BODY).toContain('api("SaveSetting", [mc])');
        expect(SET_CONTROLS_BODY).toContain('api("SaveModule", [mod, True])');
        expect(SET_CONTROLS_BODY).toContain("project.Save()");
    });

    it("does not save when nothing was applied", () => {
        expect(SET_CONTROLS_BODY).toContain('if not out["applied"]:');
    });
});

describe("both tools", () => {
    it("say plainly when the safety gate refused, instead of reporting nothing found", () => {
        // A refused gate returns an empty payload that reads exactly like "this
        // peripheral has no settings" -- a silence that has already been
        // mistaken for a measurement in this project.
        for (const body of [READ_CONTROLS_BODY, SET_CONTROLS_BODY]) {
            expect(body).toContain('"safe": SAFE');
            expect(body).toContain("if not SAFE:");
        }
    });

    it("escape non-ASCII item text, which the payload encoder cannot carry", () => {
        // Combo box items contain characters like the micro sign, and
        // json.dumps throws inside CS+ on anything outside ASCII.
        expect(READ_CONTROLS_BODY).toContain("def _asc(v):");
    });
});

describe("enabling a peripheral", () => {
    it("never generates in the same session that switched the peripheral on", async () => {
        // Doing both in one session hangs on the F families: enabling PORT on an
        // RL78/F13 was still running at fifteen minutes, while the enable alone
        // takes seven seconds and a generate alone takes nine. Neither half is
        // slow -- the combination is what stops.
        const { ENABLE_BODY, GENERATE_AND_REGISTER_BODY } = await import(
            "../../../src/scripts/peripheral-enable-script.js"
        );
        // The generate step lives in its own body...
        expect(GENERATE_AND_REGISTER_BODY).toContain("tool.Generate()");
        // ...and carries registration with it, because a generated driver that
        // is not added to the project is never compiled while the build still
        // reports success.
        expect(GENERATE_AND_REGISTER_BODY).toContain("project.File.Add(full)");
        expect(GENERATE_AND_REGISTER_BODY).toContain("project.File.Information()");
        // Membership is not the same question as existence on disk.
        expect(GENERATE_AND_REGISTER_BODY).not.toContain("project.File.Exists");
        expect(ENABLE_BODY).toContain('ARGS["registerFiles"]');
    });
});
