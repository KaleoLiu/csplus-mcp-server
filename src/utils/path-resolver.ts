import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CsPlusConfig, CsPlusInstallation } from "../config/types.js";

export class InstallationNotFoundError extends Error {}

export function resolveInstallation(config: CsPlusConfig, version?: string): CsPlusInstallation {
    if (config.installations.length === 0) {
        throw new InstallationNotFoundError(
            "No CS+ for CC installation found. Set CSPLUS_PATH to the CC folder " +
                '(e.g. "C:\\Program Files (x86)\\Renesas Electronics\\CS+\\CC").',
        );
    }
    const wanted = version ?? config.defaultInstallation;
    const found = config.installations.find((i) => i.version === wanted) ?? config.installations[0];
    return found;
}

/**
 * The console build of CS+. Unlike CubeSuiteW+.exe it shows no main window and
 * exits when its work (or its /ps script) finishes.
 */
export function resolveCsPlusCliExe(config: CsPlusConfig, version?: string): string {
    const exe = join(resolveInstallation(config, version).basePath, "CubeSuite+.exe");
    if (!existsSync(exe)) {
        throw new InstallationNotFoundError(`CubeSuite+.exe not found at: ${exe}`);
    }
    return exe;
}

/** The GUI build. Needed only when a window or a long-lived session is wanted. */
export function resolveCsPlusGuiExe(config: CsPlusConfig, version?: string): string {
    const exe = join(resolveInstallation(config, version).basePath, "CubeSuiteW+.exe");
    if (!existsSync(exe)) {
        throw new InstallationNotFoundError(`CubeSuiteW+.exe not found at: ${exe}`);
    }
    return exe;
}
