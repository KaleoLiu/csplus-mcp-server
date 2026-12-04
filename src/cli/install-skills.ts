#!/usr/bin/env node
/**
 * Copy the bundled skills into the current project's `.claude/skills/`.
 *
 * Shipping them inside the package is not enough, which is easy to miss: Claude
 * Code loads skills from `<project>/.claude/skills/` and `~/.claude/skills/`,
 * and a dependency's `node_modules/<pkg>/.claude/skills/` is neither. Verified
 * by installing the tarball into a scratch project -- the files are on disk and
 * would never be read.
 *
 * That matters more than a missing convenience. The skills carry the warnings
 * about actions that cannot be undone: a hard kill costing a physical USB
 * replug, an option byte value that locks the chip permanently, `run` being a
 * reset rather than a continue. A customer whose agent cannot see them gets the
 * tool without them.
 *
 *     npx csplus-install-skills            copy into ./.claude/skills
 *     npx csplus-install-skills --user     copy into ~/.claude/skills instead
 *     npx csplus-install-skills --force    overwrite skills already there
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE = join(PACKAGE_ROOT, ".claude", "skills");

function main(argv: string[]): number {
    const toUser = argv.includes("--user");
    const force = argv.includes("--force");

    if (!existsSync(SOURCE)) {
        process.stderr.write(
            `No bundled skills found at ${SOURCE}.\n` +
                "This looks like a source checkout rather than an installed package; " +
                "the skills are already in .claude/skills/ there.\n",
        );
        return 1;
    }

    const target = toUser
        ? join(homedir(), ".claude", "skills")
        : join(process.cwd(), ".claude", "skills");

    mkdirSync(target, { recursive: true });

    const skills = readdirSync(SOURCE, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);

    const copied: string[] = [];
    const skipped: string[] = [];

    for (const skill of skills) {
        const destination = join(target, skill);
        if (existsSync(destination) && !force) {
            skipped.push(skill);
            continue;
        }
        cpSync(join(SOURCE, skill), destination, { recursive: true });
        copied.push(skill);
    }

    for (const skill of copied) process.stdout.write(`  installed  ${skill}\n`);
    for (const skill of skipped) process.stdout.write(`  kept       ${skill} (already present)\n`);

    process.stdout.write(`\n${copied.length} skill(s) into ${target}\n`);
    if (skipped.length) {
        process.stdout.write("Re-run with --force to overwrite the ones already there.\n");
    }
    if (copied.length) {
        process.stdout.write(
            "Start a new session for them to be picked up. Read USAGE.md before " +
                "attaching hardware.\n",
        );
    }
    return 0;
}

process.exit(main(process.argv.slice(2)));
