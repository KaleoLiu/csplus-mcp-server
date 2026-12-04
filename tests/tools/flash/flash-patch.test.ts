import { describe, expect, it } from "vitest";
import { parseRegions, planPatch } from "../../../src/tools/flash/csplus-flash-patch.js";

/**
 * These checks decide which kilobyte of flash gets erased, so they are worth
 * being able to verify without a board attached.
 *
 * The device layout below is what a real RL78 part reports.
 */

const SIG_OUTPUT = `
Connected to R5F1XXXX

Memory Info:
    00000000 - 0000FFFF: Code Flash 1 (Block Size: 1 KB)
    000F1000 - 000F1FFF: Data Flash 1 (Block Size: 1 KB)
`;

const REGIONS = parseRegions(SIG_OUTPUT);
const opts = (over = {}) => ({ eraseBlock: false, allowCodeFlash: false, ...over });

describe("parseRegions", () => {
    it("reads the ranges and the block size", () => {
        expect(REGIONS).toEqual([
            { start: 0x0, end: 0xffff, name: "Code Flash 1 (Block Size: 1 KB)", blockBytes: 1024 },
            {
                start: 0xf1000,
                end: 0xf1fff,
                name: "Data Flash 1 (Block Size: 1 KB)",
                blockBytes: 1024,
            },
        ]);
    });
});

describe("planPatch", () => {
    it("allows a data-flash write and needs no erase by default", () => {
        const plan = planPatch(REGIONS, 0xf1f00, 4, opts());
        expect(plan).toMatchObject({ ok: true, erase: null });
    });

    it("computes the containing block, not the address itself", () => {
        // 0xF1F00 sits in the last 1 KB block, which starts at 0xF1C00. Erasing
        // from the address instead would leave the block's real start intact and
        // wipe a kilobyte of the wrong thing.
        const plan = planPatch(REGIONS, 0xf1f00, 4, opts({ eraseBlock: true }));
        expect(plan).toMatchObject({ ok: true, erase: { start: 0xf1c00, end: 0xf1fff } });
    });

    it("refuses code flash unless the caller says so, then allows it", () => {
        const refused = planPatch(REGIONS, 0x1000, 1, opts());
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.error).toMatch(/allowCodeFlash/);

        const allowed = planPatch(REGIONS, 0x1000, 1, opts({ allowCodeFlash: true }));
        expect(allowed.ok).toBe(true);
    });

    it("rejects an address in no region at all", () => {
        const plan = planPatch(REGIONS, 0xf2000, 1, opts());
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.error).toMatch(/not in any flash region/);
    });

    it("rejects a write running past the end of its region", () => {
        const plan = planPatch(REGIONS, 0xf1ffe, 4, opts());
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.error).toMatch(/past the end/);
    });

    it("rejects an erase-and-write that straddles two blocks", () => {
        // Erasing only the first block and then writing across the boundary would
        // half-succeed, and the half that failed would not be obvious.
        const plan = planPatch(REGIONS, 0xf13fe, 8, opts({ eraseBlock: true }));
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.error).toMatch(/spans more than one block/);
    });

    it("will not guess a block size the device did not report", () => {
        const unknown = [{ start: 0, end: 0xffff, name: "Code Flash 1", blockBytes: null }];
        const plan = planPatch(unknown, 0x100, 1, opts({ eraseBlock: true, allowCodeFlash: true }));
        expect(plan.ok).toBe(false);
        if (!plan.ok) expect(plan.error).toMatch(/did not report a block size/);
    });
});
