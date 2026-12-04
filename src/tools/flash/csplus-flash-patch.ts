import { z } from "zod";
import type { CsPlusConfig } from "../../config/types.js";
import {
    type ConnectionOptions,
    connectionArgs,
    connectionSchema,
    RfpCli,
    summariseRfp,
} from "../../core/rfp-cli.js";
import {
    errorResult,
    jsonResult,
    type ToolDefinition,
    type ToolHandler,
} from "../../server/tool-interface.js";

/**
 * Write a few bytes of flash at an address, without an image file and without a
 * debug session.
 *
 * The obvious switches for this do not work on RL78:
 * `-write32` and `-writebit` both fail with "This device does not
 * support Read memory" -- a partial write needs read-modify-write, and RL78
 * cannot be read back at all through the programming interface. What does work
 * is `-data <address> <bytes> -program -noerase`, which programs the bytes
 * directly, and `-erase -range` which erases only the blocks it is given.
 *
 * Verified by reading the result back through a debug session, since rfp-cli
 * cannot verify its own writes here:
 *
 *     -data 0xF1F00 A5A55A5A -program -noerase
 *       0xF1F00 -> A5 A5 5A 5A     0xF1F20 -> FF (untouched)
 *       0xF1000 -> the existing record, intact
 *     -erase -range 0xF1C00,0xF1FFF
 *       0xF1F00 -> FF              0xF1000 -> still intact
 *
 * The real constraint turned out to be stricter than "bits can only be cleared",
 * and better: rfp-cli programs a whole block at a time, so a write into a block
 * that already holds anything is refused by the device --
 * `E1000011: A write error occurred in the device`. Measured by writing four
 * bytes into a freshly erased block (fine), then four more elsewhere in the same
 * block (refused). One byte or four makes no difference; blank or not does.
 *
 * So this can fill blank flash, or erase a block and rewrite it. What it cannot
 * do is amend a block in place -- and that includes appending a record next to
 * existing ones, which is exactly what a device's own PFDL code does and why
 * incremental data-flash updates still belong to the application.
 */

const HEX_BYTES = /^[0-9A-Fa-f]+$/;
/** `    00000000 - 0000FFFF: Code Flash 1 (Block Size: 1 KB)` */
const MEMORY_LINE = /^\s*([0-9A-Fa-f]{8})\s*-\s*([0-9A-Fa-f]{8}):\s*(.+?)\s*$/gm;
const BLOCK_SIZE = /Block Size:\s*(\d+)\s*(K?)B/i;

export const definition: ToolDefinition = {
    name: "csplus_flash_patch",
    description:
        "Write specific bytes to a flash address through the emulator, without building or " +
        "downloading an image. Needs no debug session. It writes whole blocks, so the target " +
        "block must be blank -- writing into one that already holds anything is refused by the " +
        "device, and eraseBlock erases the entire 1 KB block to make room. rfp-cli cannot read " +
        "RL78 flash back, so this cannot verify itself: check with csplus_read_memory in a " +
        "debug session.",
    inputSchema: {
        ...connectionSchema,
        address: z
            .string()
            .describe('Address to write at, e.g. "0xF1F00". Data flash on RL78 starts at 0xF1000.'),
        data: z
            .string()
            .describe(
                'Bytes as hex, in memory order, no separators or prefix -- "A5A55A5A" writes ' +
                    "A5 A5 5A 5A at the address.",
            ),
        eraseBlock: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Erase the block containing the address first. Required unless that block is " +
                    "already blank: rfp-cli programs whole blocks, so writing into one that " +
                    "holds anything at all is refused by the device (E1000011), no matter how " +
                    "few bytes you are writing. Erasing takes everything else in the block with " +
                    "it -- 1 KB on RL78.",
            ),
        allowCodeFlash: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Required to write anywhere in code flash. That is the program itself: a wrong " +
                    "byte there does not fail at write time, it fails when the device next runs " +
                    "that instruction.",
            ),
    },
    category: "flash",
    annotations: {
        title: "CS+ Flash Patch",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
    },
};

export interface Region {
    start: number;
    end: number;
    name: string;
    blockBytes: number | null;
}

export function parseRegions(out: string): Region[] {
    const regions: Region[] = [];
    for (const m of out.matchAll(MEMORY_LINE)) {
        const size = BLOCK_SIZE.exec(m[3]);
        regions.push({
            start: Number.parseInt(m[1], 16),
            end: Number.parseInt(m[2], 16),
            name: m[3],
            blockBytes: size ? Number.parseInt(size[1], 10) * (size[2] ? 1024 : 1) : null,
        });
    }
    return regions;
}

const hex = (n: number) => `0x${n.toString(16).toUpperCase().padStart(8, "0")}`;

export type PatchPlan =
    | { ok: true; region: Region; erase: { start: number; end: number } | null }
    | { ok: false; error: string };

/**
 * Decide what to do before touching the device: which region the address is in,
 * whether the caller has said they mean it, and exactly which block to erase.
 *
 * Separated out because these are the checks that prevent destroying the wrong
 * kilobyte of flash, and they should be verifiable without a board attached.
 */
export function planPatch(
    regions: Region[],
    address: number,
    byteCount: number,
    options: { eraseBlock: boolean; allowCodeFlash: boolean },
): PatchPlan {
    const region = regions.find((r) => address >= r.start && address <= r.end);
    if (!region) {
        return {
            ok: false,
            error:
                `${hex(address)} is not in any flash region this device reports:\n` +
                regions.map((r) => `  ${hex(r.start)}-${hex(r.end)}  ${r.name}`).join("\n"),
        };
    }

    if (/code\s*flash/i.test(region.name) && !options.allowCodeFlash) {
        return {
            ok: false,
            error:
                `${hex(address)} is in ${region.name} -- the program itself. Pass ` +
                "allowCodeFlash: true if that is really the intent.\n\n" +
                "A wrong byte in code flash does not fail now; it fails when the device next " +
                "executes it, which usually looks like a hardware fault. Rebuilding and " +
                "reflashing the whole image with csplus_flash_program is safer whenever the " +
                "change belongs in the source.",
        };
    }

    const end = address + byteCount - 1;
    if (end > region.end) {
        return {
            ok: false,
            error:
                `${byteCount} bytes at ${hex(address)} would run past the end of ` +
                `${region.name} (${hex(region.end)}).`,
        };
    }

    if (!options.eraseBlock) return { ok: true, region, erase: null };

    if (!region.blockBytes) {
        return {
            ok: false,
            error:
                `The device did not report a block size for ${region.name}, so the range to ` +
                "erase cannot be worked out safely. Erase with csplus_flash_erase instead, or " +
                "write without eraseBlock.",
        };
    }

    const blockStart =
        region.start + Math.floor((address - region.start) / region.blockBytes) * region.blockBytes;
    const blockEnd = Math.min(blockStart + region.blockBytes - 1, region.end);
    if (end > blockEnd) {
        return {
            ok: false,
            error:
                `The write spans more than one block (${hex(blockStart)}-${hex(blockEnd)} then ` +
                "past it). Erase and write one block at a time.",
        };
    }

    return { ok: true, region, erase: { start: blockStart, end: blockEnd } };
}

export function createHandler(config: CsPlusConfig): ToolHandler {
    const rfp = new RfpCli(config);

    return async (args) => {
        const data = (args.data as string).replace(/\s+/g, "");
        const address = Number.parseInt((args.address as string).trim(), 16);

        if (!HEX_BYTES.test(data) || data.length % 2 !== 0) {
            return errorResult(
                `data must be an even number of hex digits, got "${args.data}". ` +
                    'Write the bytes in memory order with no prefix, e.g. "A5A55A5A".',
            );
        }
        if (!Number.isFinite(address)) {
            return errorResult(`Could not read "${args.address}" as a hex address.`);
        }

        const connection = connectionArgs(args as unknown as ConnectionOptions);

        try {
            // Ask the device for its own map rather than assuming a block size:
            // erasing a computed range that does not match the real blocks is how
            // the wrong part of flash gets destroyed.
            const sig = summariseRfp(await rfp.run([...connection, "-sig"]));
            if (!sig.success) {
                return errorResult(
                    `Could not connect to read the memory map.\n${sig.output || "(no output)"}`,
                );
            }
            const plan = planPatch(parseRegions(sig.output), address, data.length / 2, {
                eraseBlock: args.eraseBlock === true,
                allowCodeFlash: args.allowCodeFlash === true,
            });
            if (!plan.ok) return errorResult(plan.error);
            const { region } = plan;

            const steps: Array<{ step: string; range?: string; ok: boolean }> = [];

            if (plan.erase) {
                const { start, end: blockEnd } = plan.erase;
                const erase = summariseRfp(
                    await rfp.run([
                        ...connection,
                        "-erase",
                        "-range",
                        `${hex(start)},${hex(blockEnd)}`,
                    ]),
                );
                steps.push({
                    step: "erase",
                    range: `${hex(start)}-${hex(blockEnd)}`,
                    ok: erase.success,
                });
                if (!erase.success) {
                    return errorResult(
                        `Erasing ${hex(start)}-${hex(blockEnd)} failed, so nothing was written.\n` +
                            erase.output,
                    );
                }
            }

            const write = summariseRfp(
                await rfp.run([
                    ...connection,
                    "-data",
                    hex(address),
                    data.toUpperCase(),
                    "-program",
                    "-noerase",
                ]),
            );
            steps.push({ step: "program", ok: write.success });

            if (!write.success) {
                // E1000011 is the device refusing to program a block that is not
                // blank, and it is by far the likeliest reason to land here. It
                // reads like a hardware fault, so say what it actually means.
                const notBlank = /E1000011/.test(write.output);
                return errorResult(
                    `Writing ${data.length / 2} bytes at ${hex(address)} failed.\n` +
                        (write.errorLines.join("\n") || write.output) +
                        (notBlank && args.eraseBlock !== true
                            ? "\n\nE1000011 here means the block is not blank. rfp-cli programs " +
                              "a whole block at a time, so anything already in it -- even one " +
                              "byte, even somewhere else in the block -- makes the write " +
                              "impossible. Pass eraseBlock: true to erase and rewrite it, " +
                              "remembering that takes the rest of the block with it.\n\n" +
                              "If the block holds records the device appends to, this is the " +
                              "wrong tool: only the application's own flash code can add to a " +
                              "block in place."
                            : ""),
                );
            }

            return jsonResult({
                address: hex(address),
                bytes: data.length / 2,
                data: data.toUpperCase(),
                region: region.name,
                erasedFirst: args.eraseBlock === true,
                steps,
                verification:
                    "Not verified, and rfp-cli cannot verify it: this device does not support " +
                    "reading flash back through the programming interface. To confirm, open a " +
                    "debug session (csplus_debug_start with download disabled, so the image is " +
                    `not rewritten) and read ${hex(address)} with csplus_read_memory.`,
                ...(args.eraseBlock !== true
                    ? {
                          note:
                              "Written without erasing, which only succeeds because the block " +
                              "was blank. A further write anywhere in this block will now be " +
                              "refused (E1000011) until it is erased.",
                      }
                    : {}),
            });
        } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
        }
    };
}
