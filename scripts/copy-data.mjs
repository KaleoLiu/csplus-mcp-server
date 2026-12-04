#!/usr/bin/env node
/**
 * Copy src/data into dist/data after compilation.
 *
 * tsc only emits JavaScript, so data files the server reads at runtime would be
 * missing from a published package. Run as part of `npm run build`.
 */
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "src", "data");
const to = join(root, "dist", "data");

if (!existsSync(from)) {
    console.log("no src/data to copy");
    process.exit(0);
}

mkdirSync(to, { recursive: true });
cpSync(from, to, { recursive: true });
console.log(`copied ${from} -> ${to}`);
