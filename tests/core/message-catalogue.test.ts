import { describe, expect, it } from "vitest";
import {
    catalogueSize,
    extractCodes,
    lookupMessage,
    severityOf,
} from "../../src/core/message-catalogue.js";

describe("message catalogue", () => {
    it("loads the generated dataset", () => {
        expect(catalogueSize()).toBeGreaterThan(1000);
    });

    it("resolves a CC-RL compiler code", () => {
        const entry = lookupMessage("E0520029");
        expect(entry).toMatchObject({ origin: "CC-RL", message: "Expected an expression." });
    });

    it("resolves a CS+ IDE code including its suggested action", () => {
        const entry = lookupMessage("E1710124");
        expect(entry?.origin).toBe("CS+");
        expect(entry?.action).toMatch(/connect to the debug tool/i);
    });

    it("is case-insensitive and tolerates surrounding whitespace", () => {
        expect(lookupMessage(" e0520029 ")?.code).toBe("E0520029");
    });

    it("returns null for a code that does not exist", () => {
        expect(lookupMessage("E9999999")).toBeNull();
    });

    it("keeps two manual entries sharing one code as distinct lines, not a merged run-on sentence", () => {
        // C0149999 is a rare manual quirk: the same code number is reused for two
        // unrelated internal errors, each with its own [Message]/[Explanation]. Space-
        // joining them would read as one garbled sentence; extraction must keep them
        // as separate newline-delimited entries instead.
        const entry = lookupMessage("C0149999");
        expect(entry?.message.split("\n")).toEqual([
            "Internal Error : Exceeds check_folder limit (1024).",
            "Internal Error : VIA_ENV_SETUP is not correct.",
        ]);
        expect(entry?.explanation?.split("\n")).toHaveLength(2);
    });

    it("still space-joins multi-paragraph text within a single manual section", () => {
        // E0562001's [Explanation] is split across two paragraphs in the manual but
        // reads as one continuous thought; that should remain newline-joined too, so
        // the two forms are distinguishable, but each half must survive intact.
        const entry = lookupMessage("E0562001");
        expect(entry?.explanation).toBe(
            "option cannot be specified on the command line.\nSpecify this option in a subcommand file.",
        );
    });
});

describe("extractCodes", () => {
    it("finds every distinct code in build output, in order", () => {
        const text = [
            "r_main.c(87):E0520029:Expected an expression",
            'W0561520:"user option byte" in ".option_byte" created by device file',
            "[direct cause] Symbol not found.(E1245061)",
            "r_main.c(90):E0520029:Expected an expression",
        ].join("\n");
        expect(extractCodes(text)).toEqual(["E0520029", "W0561520", "E1245061"]);
    });

    it("ignores tokens that only look like codes", () => {
        // Wrong leading letter, and too few digits.
        expect(extractCodes("X9999999 and E052002")).toEqual([]);
    });
});

describe("severityOf", () => {
    it("maps the leading letter to a severity", () => {
        expect(severityOf("F0000001")).toBe("fatal");
        expect(severityOf("E0000001")).toBe("error");
        expect(severityOf("W0000001")).toBe("warning");
        expect(severityOf("M0000001")).toBe("information");
    });
});
