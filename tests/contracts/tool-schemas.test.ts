import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ToolCategory, ToolDefinition, ToolModule } from "../../src/server/tool-interface.js";

/**
 * Mechanical, source-level checks over every tool's `definition`: shape of the
 * name, presence of documentation, and the schema/annotation invariants that do
 * not need CS+ (or even a compiled dist/) to verify.
 *
 * tests/tool-contracts.test.ts already covers, via a dist/ subprocess: unique
 * csplus_-prefixed names and a 40-character minimum description. This file is
 * deliberately narrower and does not repeat those -- it imports the TypeScript
 * sources directly (no `npm run build` required) and checks what that suite
 * does not: the strict name pattern, per-parameter `.describe()` coverage,
 * category membership, and annotation completeness.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = join(__dirname, "..", "..", "src", "tools");

const KNOWN_CATEGORIES: ReadonlySet<ToolCategory> = new Set([
    "project",
    "build",
    "config",
    "codegen",
    "debug",
    "flash",
    "analysis",
]);

const NAME_PATTERN = /^csplus_[a-z_]+$/;

interface DiscoveredTool {
    /** e.g. "build/csplus-build" */
    id: string;
    /** The folder the file was found in -- the registry's idea of the category. */
    folder: string;
    definition: ToolDefinition;
}

async function discoverAll(): Promise<DiscoveredTool[]> {
    const categories = readdirSync(TOOLS_DIR, { withFileTypes: true }).filter((e) =>
        e.isDirectory(),
    );

    const found: DiscoveredTool[] = [];
    for (const category of categories) {
        const categoryDir = join(TOOLS_DIR, category.name);
        const files = readdirSync(categoryDir).filter(
            (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
        );
        for (const file of files) {
            const modulePath = join(categoryDir, file);
            const mod = (await import(
                `file://${modulePath.replace(/\\/g, "/")}`
            )) as Partial<ToolModule>;
            if (!mod.definition || !mod.createHandler) {
                throw new Error(`${modulePath} does not export both definition and createHandler`);
            }
            found.push({
                id: `${category.name}/${file.replace(/\.ts$/, "")}`,
                folder: category.name,
                definition: mod.definition,
            });
        }
    }
    return found;
}

const tools = await discoverAll();

describe("every tool file exports a well-formed definition", () => {
    it("found at least one tool", () => {
        expect(tools.length).toBeGreaterThan(0);
    });

    it("has a unique name per tool", () => {
        const names = tools.map((t) => t.definition.name);
        expect(new Set(names).size).toBe(names.length);
    });

    for (const { id, folder, definition } of tools) {
        describe(id, () => {
            it(`name "${definition.name}" matches ^csplus_[a-z_]+$`, () => {
                expect(definition.name).toMatch(NAME_PATTERN);
            });

            // The registry derives the category from the DIRECTORY
            // (tool-registry.ts logs the loop variable, not this field), so
            // nothing at run time notices when the two disagree. Moving a tool
            // between folders and forgetting to edit `category` therefore
            // typechecks, passes the membership check below, and leaves the
            // field quietly lying -- which is exactly what a docs generator or
            // a SKILL.md would read. Pin them together here, cheaply.
            it(`declares category "${folder}", matching the folder it lives in`, () => {
                expect(definition.category).toBe(folder);
            });

            it("has a non-empty description", () => {
                expect(definition.description.trim().length).toBeGreaterThan(0);
            });

            it(`belongs to a known category (got "${definition.category}")`, () => {
                expect(KNOWN_CATEGORIES.has(definition.category)).toBe(true);
            });

            it("declares an annotations object with a title", () => {
                expect(definition.annotations).toBeDefined();
                expect(definition.annotations?.title).toBeTruthy();
            });

            it("declares a readOnlyHint (explicit, not left to the client's default)", () => {
                expect(typeof definition.annotations?.readOnlyHint).toBe("boolean");
            });

            it("every declared input parameter has a non-empty .describe()", () => {
                const undocumented = Object.entries(definition.inputSchema)
                    .filter(([, schema]) => !schema.description || schema.description.trim() === "")
                    .map(([key]) => key);
                expect(undocumented, `undocumented parameters: ${undocumented.join(", ")}`).toEqual(
                    [],
                );
            });
        });
    }
});
