import { z } from "zod";

export const installationSchema = z.object({
    version: z.string(),
    basePath: z.string(),
});

export const configSchema = z.object({
    installations: z.array(installationSchema).default([]),
    defaultInstallation: z.string().default("installed"),
    toolchainPaths: z
        .object({
            ccrlBin: z.string().optional(),
            rfpCli: z.string().optional(),
        })
        .default({}),
    consoleCodepage: z.number().int().positive().default(950),
    logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
    timeouts: z
        .object({
            scriptMs: z.number().int().positive().default(180_000),
            buildMs: z.number().int().positive().default(300_000),
            rfpMs: z.number().int().positive().default(120_000),
            processDefaultMs: z.number().int().positive().default(60_000),
        })
        .default({}),
});
