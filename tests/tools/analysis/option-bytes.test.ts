import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import * as optionBytes from "../../../src/tools/analysis/csplus-option-bytes.js";

/**
 * The tool that exists because the option bytes have two sources that can
 * disagree. Measured 2026-08-06: one real project carried FFF3EA/84 in the link
 * option UI fields and EFFFEA/85 in "other additional options". CS+ puts the UI
 * fields first on the rlink command line, so the additional options won by
 * coming last -- the image was correct by accident. The build succeeded with
 * zero warnings while the UI displayed the value that locks the chip, and
 * nothing anywhere reported it.
 *
 * Everything here reads files. No CS+, no target, no emulator.
 */

const handler = optionBytes.createHandler(loadConfig());
let dir = "";

function textOf(result: { content: Array<{ text?: string }> }): string {
    return result.content.map((c) => c.text ?? "").join("\n");
}

/**
 * A .mtpj carrying both option-byte sources for one build mode, in the shape
 * the parser actually reads: per-index elements, not attributes.
 */
function project(options: {
    ocdbgUi?: string;
    userOptUi?: string;
    additional?: string;
    buildMode?: string;
}): string {
    const mode = options.buildMode ?? "DefaultBuild";
    return `<?xml version="1.0" encoding="utf-8"?>
<MicomToolCommonProjectFile>
  <CurrentBuildMode>${mode}</CurrentBuildMode>
  <BuildMode-0>${mode}</BuildMode-0>
  <LinkOptionUserOptByte-0>${options.userOptUi ? "True" : "False"}</LinkOptionUserOptByte-0>
  <LinkOptionUserOptByteValue-0>${options.userOptUi ?? ""}</LinkOptionUserOptByteValue-0>
  <LinkOptionOcdbg-0>${options.ocdbgUi ? "True" : "False"}</LinkOptionOcdbg-0>
  <LinkOptionOcdbgValue-0>${options.ocdbgUi ?? ""}</LinkOptionOcdbgValue-0>
  <LinkOptionOtherAdditionalOptions-0>${options.additional ?? ""}</LinkOptionOtherAdditionalOptions-0>
</MicomToolCommonProjectFile>`;
}

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-optbytes-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function writeProject(name: string, xml: string): string {
    const path = join(dir, `${name}.mtpj`);
    writeFileSync(path, xml, "utf8");
    return path;
}

describe("csplus_option_bytes", () => {
    it("explains an unreadable project rather than throwing", async () => {
        const result = await handler({ projectPath: join(dir, "__absent__.mtpj") });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Could not read/);
    });

    it("says so when the file has no build modes with link options", async () => {
        const path = writeProject("empty", '<?xml version="1.0"?><Nothing/>');

        const result = await handler({ projectPath: path });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/no build modes with link options/);
    });

    it("lists the available modes when asked for one that does not exist", async () => {
        const path = writeProject("modes", project({ ocdbgUi: "85" }));

        const result = await handler({ projectPath: path, buildMode: "NoSuchMode" });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/No build mode "NoSuchMode"/);
        expect(textOf(result)).toMatch(/DefaultBuild/);
    });

    it("reports both sources separately, so a disagreement is visible", async () => {
        // The measured case: the UI field says 84, the additional options say 85.
        const path = writeProject(
            "conflict",
            project({
                ocdbgUi: "84",
                userOptUi: "FFF3EA",
                additional: "-user_opt_byte=EFFFEA -ocdbg=85",
            }),
        );

        const payload = JSON.parse(textOf(await handler({ projectPath: path })));

        expect(payload.sources.linkOptionUiField.c3).toBe("0x84");
        expect(payload.sources.otherAdditionalOptions.c3).toBe("0x85");
    });

    it("resolves the effective value to the one that wins, which is the later switch", async () => {
        const path = writeProject(
            "precedence",
            project({ ocdbgUi: "84", additional: "-ocdbg=85" }),
        );

        const payload = JSON.parse(textOf(await handler({ projectPath: path })));

        // CS+ emits the UI fields first, so a duplicate in the additional
        // options overrides them.
        expect(payload.effective.c3).toBe("0x85");
    });

    it("flags 0x84 even when it is the overridden value, because it locks the chip", async () => {
        const path = writeProject("danger", project({ ocdbgUi: "84", additional: "-ocdbg=85" }));

        const payload = JSON.parse(textOf(await handler({ projectPath: path })));

        expect(payload.findings.length).toBeGreaterThan(0);
        expect(JSON.stringify(payload.findings)).toMatch(/0x84|84/);
    });

    it("decodes on-chip debug but deliberately leaves 0xC1 and 0xC2 raw", async () => {
        const path = writeProject("decode", project({ ocdbgUi: "85", userOptUi: "EFFFEA" }));

        const payload = JSON.parse(textOf(await handler({ projectPath: path })));

        expect(payload.onChipDebug).not.toBeNull();
        expect(payload.notDecoded.note).toMatch(/hardware manual/);
        // A clock table reconstructed from memory is the exact failure this tool
        // exists to prevent, so C2 must stay undecoded.
        expect(payload.notDecoded).toHaveProperty("c2");
    });

    it("prefers the image over the project when one is given, since that is what gets programmed", async () => {
        const path = writeProject("withimage", project({ ocdbgUi: "84" }));
        const mot = join(dir, "app.mot");
        // S1 record covering 0x000C0-0x000C3 with EF FF EA 85.
        // count 07 = 2 address + 4 data + 1 checksum; checksum 0xFF - (sum & 0xFF).
        writeFileSync(mot, "S10700C0EFFFEA85DB\nS9030000FC\n", "utf8");

        const payload = JSON.parse(textOf(await handler({ projectPath: path, imagePath: mot })));

        expect(payload.image).not.toBeNull();
        expect(payload.image.bytes.c3).toBe("0x85");
        expect(payload.onChipDebug).not.toBeNull();
    });

    it("still answers when there is no image, falling back to the project's intent", async () => {
        const path = writeProject("noimage", project({ ocdbgUi: "85" }));

        const payload = JSON.parse(textOf(await handler({ projectPath: path })));

        expect(payload.image).toBeNull();
        expect(payload.effective.c3).toBe("0x85");
    });
});
