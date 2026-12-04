/** A single CS+ for CC installation. */
export interface CsPlusInstallation {
    /** Product version, e.g. "9.16.00.09". */
    version: string;
    /** Root of the CC folder, e.g. "C:\\Program Files (x86)\\Renesas Electronics\\CS+\\CC". */
    basePath: string;
}

/** Toolchain (compiler package) locations. Discovered under <basePath>\CC-RL\<version>. */
export interface ToolchainPaths {
    /** Absolute path to CC-RL bin folder (ccrl.exe, rlink.exe, ...). */
    ccrlBin?: string;
    /** Absolute path to rfp-cli.exe (Renesas Flash Programmer CLI). */
    rfpCli?: string;
}

export interface CsPlusConfig {
    installations: CsPlusInstallation[];
    /** Version string of the installation to use by default. */
    defaultInstallation: string;
    toolchainPaths: ToolchainPaths;
    /**
     * Windows console code page used to decode CS+ stdout.
     * CS+ writes in the OEM code page, NOT UTF-8. 950 = Traditional Chinese.
     */
    consoleCodepage: number;
    logLevel: "debug" | "info" | "warn" | "error";
    timeouts: {
        /** A /ps script run includes CS+ startup + project load: allow generous time. */
        scriptMs: number;
        buildMs: number;
        rfpMs: number;
        processDefaultMs: number;
    };
}
