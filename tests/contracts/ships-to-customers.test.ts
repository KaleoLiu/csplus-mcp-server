/**
 * This server is a general-purpose product that gets handed to customers, so
 * nothing belonging to one particular firmware may live inside it. That is a
 * rule someone has to keep remembering, which is why it is a test instead.
 *
 * It cannot check for a customer's *name* -- writing the name into a denylist
 * would put it back in the repository, which is the thing being prevented. So it
 * checks the shapes that firmware-specific work actually arrives in, both of
 * which happened for real:
 *
 *   1. An absolute path into somebody's home directory. The live dashboard was
 *      first written with a customer's project path, variable names and enum
 *      tables compiled in; the hard-coded `<drive>:\Users\...\Project.mtpj` is
 *      the part a machine can recognise.
 *   2. A real watch file committed next to the example. A watch file is entirely
 *      firmware-specific and belongs in the firmware's own repository.
 *
 * Neither rule is clever. Both would have failed on the code as first written.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Machine-written reference data, not something a human puts a path into. */
const EXCLUDED_DIRS = new Set(["node_modules", "dist", ".git", "chm", "data"]);
const SOURCE_EXTENSIONS = new Set([".ts", ".mjs", ".js", ".json", ".html"]);

function sourceFilesUnder(...roots: string[]): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (EXCLUDED_DIRS.has(entry.name)) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (SOURCE_EXTENSIONS.has(extname(entry.name))) found.push(full);
        }
    };
    for (const root of roots) {
        try {
            if (statSync(root).isDirectory()) walk(root);
        } catch {
            /* an optional directory that is not present is not a failure */
        }
    }
    return found;
}

describe("nothing firmware-specific ships inside this server", () => {
    it("has no absolute path into a user's home directory", () => {
        /* <drive>:\Users\... or <drive>:/Users/... -- someone's actual machine,
           which is how a specific project's location gets baked in. */
        const homePath = /[A-Za-z]:[\\/]+Users[\\/]/;

        const offenders = sourceFilesUnder(join(REPO, "src"), join(REPO, "tools"))
            .filter((file) => homePath.test(readFileSync(file, "utf8")))
            .map((file) => relative(REPO, file));

        expect(
            offenders,
            "A path into a home directory means a particular machine's copy of a " +
                "particular project. Take it from configuration instead, and keep the " +
                "configuration with the firmware it describes.",
        ).toEqual([]);
    });

    it("carries an example watch file and no real one", () => {
        const dashboard = join(REPO, "tools", "live-dashboard");
        let entries: string[];
        try {
            entries = readdirSync(dashboard);
        } catch {
            return; /* the dashboard is optional; absence is not a failure */
        }

        const watchFiles = entries.filter((name) => name.endsWith(".json"));
        expect(watchFiles).toContain("watch.example.json");

        const real = watchFiles.filter((name) => name !== "watch.example.json");
        expect(
            real,
            "A watch file names one firmware's variables and belongs in that " +
                "firmware's repository, not in this one. Pass its path at run time.",
        ).toEqual([]);
    });

    it("keeps the example watch file free of a real project path", () => {
        const example = join(REPO, "tools", "live-dashboard", "watch.example.json");
        let text: string;
        try {
            text = readFileSync(example, "utf8");
        } catch {
            return;
        }
        const parsed = JSON.parse(text);
        expect(typeof parsed.projectPath).toBe("string");
        expect(parsed.projectPath).toMatch(/path[\\/]to|<[^>]+>|example/i);
    });
});
