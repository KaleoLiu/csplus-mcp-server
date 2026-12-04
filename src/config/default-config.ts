import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CsPlusConfig, CsPlusInstallation, ToolchainPaths } from "./types.js";

const CS_PLUS_ROOTS = [
    "C:\\Program Files (x86)\\Renesas Electronics\\CS+\\CC",
    "C:\\Program Files\\Renesas Electronics\\CS+\\CC",
];

const RFP_ROOTS = [
    "C:\\Program Files (x86)\\Renesas Electronics\\Programming Tools",
    "C:\\Program Files\\Renesas Electronics\\Programming Tools",
];

/** Read the product version from CubeSuite+.exe's folder, falling back to "unknown". */
function detectInstallations(): CsPlusInstallation[] {
    const found: CsPlusInstallation[] = [];
    for (const base of CS_PLUS_ROOTS) {
        if (existsSync(join(base, "CubeSuite+.exe"))) {
            found.push({ version: "installed", basePath: base });
        }
    }
    return found;
}

/**
 * CC-RL installs as <base>\CC-RL\V<x.yy.zz>\bin. Pick the highest version present.
 * Note: the Util subfolder is not a compiler version and must be skipped.
 */
function detectCcrlBin(basePath: string): string | undefined {
    const ccrlRoot = join(basePath, "CC-RL");
    if (!existsSync(ccrlRoot)) return undefined;
    let versions: string[];
    try {
        versions = readdirSync(ccrlRoot).filter((d) => /^V\d/.test(d));
    } catch {
        return undefined;
    }
    versions.sort().reverse();
    for (const v of versions) {
        const bin = join(ccrlRoot, v, "bin");
        if (existsSync(join(bin, "ccrl.exe"))) return bin;
    }
    return undefined;
}

/** rfp-cli.exe lives under "Renesas Flash Programmer V<x.yy>". Pick the highest. */
function detectRfpCli(): string | undefined {
    for (const root of RFP_ROOTS) {
        if (!existsSync(root)) continue;
        let dirs: string[];
        try {
            dirs = readdirSync(root).filter((d) => d.startsWith("Renesas Flash Programmer"));
        } catch {
            continue;
        }
        dirs.sort().reverse();
        for (const d of dirs) {
            const exe = join(root, d, "rfp-cli.exe");
            if (existsSync(exe)) return exe;
        }
    }
    return undefined;
}

export function getDefaultConfig(): CsPlusConfig {
    const installations = detectInstallations();
    const base = installations[0]?.basePath;

    const toolchainPaths: ToolchainPaths = {
        ccrlBin: base ? detectCcrlBin(base) : undefined,
        rfpCli: detectRfpCli(),
    };

    return {
        installations,
        defaultInstallation: installations[0]?.version ?? "installed",
        toolchainPaths,
        consoleCodepage: 950,
        logLevel: "info",
        timeouts: {
            scriptMs: 180_000,
            buildMs: 300_000,
            rfpMs: 120_000,
            processDefaultMs: 60_000,
        },
    };
}
