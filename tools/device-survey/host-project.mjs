/**
 * The project the survey scripts open to host their CS+ calls.
 *
 * csplus_create_project and csplus_list_devices need SOME project open -- CS+
 * refuses to run a script without one (E0218006) -- and never save it. But CS+
 * still writes a per-user `<project>.<user>.mtud` beside whatever it opens, so
 * pointing straight at a fixture would write into a directory that is read-only
 * by rule (CLAUDE.md 0). This copies the sample project to a temp directory once
 * and hosts from the copy.
 *
 * Override with HOST_PROJECT=<path to any .mtpj>.
 */
import { cpSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "sample-project");
const PROJECT_FILE = "RL78_G13_Tutorial_Basic_Operation_CC.mtpj";

export function defaultHostProject() {
    const copy = join(tmpdir(), "csplus-survey-host");
    if (!existsSync(join(copy, PROJECT_FILE))) cpSync(FIXTURE, copy, { recursive: true });
    return join(copy, PROJECT_FILE);
}
