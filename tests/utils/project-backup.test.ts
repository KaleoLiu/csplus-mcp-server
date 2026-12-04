import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupProjectFile, backupStamp } from "../../src/utils/project-backup.js";

let dir: string;
const STEM = "MyProject";

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "csplus-backup-test-"));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, body = "x") => writeFileSync(join(dir, name), body, "utf-8");

describe("backupProjectFile", () => {
    it("also copies the sibling .rcpe, which project.Save() rewrites", () => {
        write(`${STEM}.mtpj`);
        write(`${STEM}.rcpe`);

        const result = backupProjectFile(join(dir, `${STEM}.mtpj`), "STAMP");

        expect(result.files).toHaveLength(2);
        expect(existsSync(join(dir, `${STEM}.mtpj.STAMP.bak`))).toBe(true);
        expect(existsSync(join(dir, `${STEM}.rcpe.STAMP.bak`))).toBe(true);
    });

    it("matches the per-user debug file, which carries the username in its name", () => {
        write(`${STEM}.mtpj`);
        write(`${STEM}.user.mtud`);

        const result = backupProjectFile(join(dir, `${STEM}.mtpj`), "STAMP");

        expect(result.files.map((f) => f.split(/[\\/]/).pop())).toContain(
            `${STEM}.user.mtud.STAMP.bak`,
        );
    });

    it("leaves unrelated files and other projects alone", () => {
        write(`${STEM}.mtpj`);
        write("OtherProject.mtpj");
        write("main.c");
        write(`${STEM}.map`);

        backupProjectFile(join(dir, `${STEM}.mtpj`), "STAMP");

        const backups = readdirSync(dir).filter((f) => f.endsWith(".bak"));
        expect(backups).toEqual([`${STEM}.mtpj.STAMP.bak`]);
    });

    it("returns nothing when the project file does not exist", () => {
        expect(backupProjectFile(join(dir, "missing.mtpj"), "STAMP").files).toEqual([]);
    });

    it("does not treat a name that merely starts with the stem as ours", () => {
        write(`${STEM}.mtpj`);
        write(`${STEM}Extra.rcpe`);

        backupProjectFile(join(dir, `${STEM}.mtpj`), "STAMP");

        expect(readdirSync(dir)).not.toContain(`${STEM}Extra.rcpe.STAMP.bak`);
    });
});

describe("backupStamp", () => {
    it("is filesystem-safe and sorts chronologically", () => {
        const stamp = backupStamp(new Date(2026, 7, 4, 9, 5, 3));
        expect(stamp).toBe("20260804-090503");
    });
});
