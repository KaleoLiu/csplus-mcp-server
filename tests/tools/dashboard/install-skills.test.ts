/**
 * The skill installer, which exists because shipping the files was not enough.
 *
 * Claude Code reads `<project>/.claude/skills` and `~/.claude/skills`; the copy
 * inside `node_modules` is neither, so the package carried the warnings for the
 * irreversible actions and nothing could read them.
 *
 * The behaviour worth pinning is the refusal to overwrite. Someone who edits a
 * bundled skill and then upgrades must not lose that edit silently -- and
 * "silently" is the operative word, since nothing about a re-run suggests it
 * would rewrite anything.
 *
 * Run against the built CLI rather than the source, because the path it resolves
 * its skills from is relative to its own compiled location, and getting that
 * wrong is exactly the class of mistake this file is here to catch.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLI = join(REPO, "dist", "cli", "install-skills.js");

let sandbox: string;

beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "skills-"));
});

afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
});

/** Runs the CLI with cwd and home both inside the sandbox, never the real ones. */
function install(args: string[] = []) {
    const home = join(sandbox, "home");
    mkdirSync(home, { recursive: true });
    const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd: sandbox,
        encoding: "utf-8",
        env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    return { ...result, home };
}

const projectSkill = (name: string) => join(sandbox, ".claude", "skills", name, "SKILL.md");

describe("csplus-install-skills", () => {
    it("has a build to run", () => {
        expect(existsSync(CLI), `${CLI} is missing -- run \`npm run build\``).toBe(true);
    });

    it("copies the skills where Claude Code will look for them", () => {
        const result = install();

        expect(result.status).toBe(0);
        expect(existsSync(projectSkill("csplus-debug-hardware"))).toBe(true);
        expect(existsSync(projectSkill("csplus-flash"))).toBe(true);
        expect(result.stdout).toMatch(/installed/);
    });

    it("keeps a skill that is already there, rather than quietly replacing it", () => {
        install();
        const target = projectSkill("csplus-flash");
        writeFileSync(target, "locally edited");

        const result = install();

        expect(result.status).toBe(0);
        expect(readFileSync(target, "utf8")).toBe("locally edited");
        expect(result.stdout).toMatch(/kept/);
        expect(result.stdout).toMatch(/--force/);
    });

    it("replaces them when asked to, so an upgrade is still possible", () => {
        install();
        const target = projectSkill("csplus-flash");
        writeFileSync(target, "locally edited");

        const result = install(["--force"]);

        expect(result.status).toBe(0);
        expect(readFileSync(target, "utf8")).not.toBe("locally edited");
        expect(result.stdout).toMatch(/installed/);
    });

    it("installs into the home directory instead when asked", () => {
        const result = install(["--user"]);

        expect(result.status).toBe(0);
        expect(existsSync(join(result.home, ".claude", "skills", "csplus-flash", "SKILL.md"))).toBe(
            true,
        );
        // ...and not into the project, which is the whole point of the flag.
        expect(existsSync(projectSkill("csplus-flash"))).toBe(false);
    });
});
