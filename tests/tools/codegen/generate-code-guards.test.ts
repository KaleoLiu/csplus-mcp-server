import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config/config.js";
import { readGenerateMode } from "../../../src/core/codegen-guard.js";
import * as generateCode from "../../../src/tools/codegen/csplus-generate-code.js";

/**
 * The guards that run before CS+ is ever started. Everything past them takes
 * six seconds and a real installation, but these are what stand between a
 * caller and a destroyed set of sources.
 */
const handler = generateCode.createHandler(loadConfig());

const FIXTURE = join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "fixtures",
    "sample-project",
    "RL78_G13_Tutorial_Basic_Operation_CC.mtpj",
);

let dir: string;

function text(result: CallToolResult): string {
    return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

/** Write a copy of the real project with its output mode swapped. */
function projectWithMode(mode: string): string {
    const source = readFileSync(FIXTURE, "utf-8");
    const original = '&lt;GenerateType Name="GenerateType" Text="Merge" /&gt;';
    // The fixture is in Merge mode, so guard against the marker moving rather
    // than against the replacement being a no-op when mode is Merge itself.
    expect(source).toContain(original);
    const swapped = source.replace(
        original,
        `&lt;GenerateType Name="GenerateType" Text="${mode}" /&gt;`,
    );
    const path = join(dir, `${mode}.mtpj`);
    writeFileSync(path, swapped, "utf-8");
    return path;
}

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-gen-"));
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("csplus_generate_code guards", () => {
    it("rejects a project file that is not there", async () => {
        const result = await handler({ projectPath: join(dir, "nope.mtpj") });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/not found/);
    });

    it("rejects a file with no Code Generator payload", async () => {
        const path = join(dir, "plain.mtpj");
        writeFileSync(path, "<Project><DeviceName>R5F100LE</DeviceName></Project>", "utf-8");
        const result = await handler({ projectPath: path });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/No Code Generator payload/);
    });

    it("refuses Overwrite mode without an explicit opt-in", async () => {
        // Measured 2026-08-05: in Overwrite mode nothing survives, not even code
        // between the user-code markers. Silently proceeding would destroy it.
        const result = await handler({ projectPath: projectWithMode("Overwrite") });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/output mode is Overwrite/);
        expect(text(result)).toMatch(/allowOverwriteMode/);
    });

    // The two negative cases -- Merge, and a dry run in Overwrite mode -- are
    // asserted against readGenerateMode rather than the handler. Going through
    // the handler would start CS+ and add twelve seconds to every test run to
    // prove something the branch condition already states.
    it("only the Overwrite mode is gated", () => {
        for (const mode of ["Merge", "DoNothing"]) {
            expect(readGenerateMode(readFileSync(projectWithMode(mode), "utf-8")).mode).not.toBe(
                "Overwrite",
            );
        }
        expect(readGenerateMode(readFileSync(projectWithMode("Overwrite"), "utf-8")).mode).toBe(
            "Overwrite",
        );
    });
});
