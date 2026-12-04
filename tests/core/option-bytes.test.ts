import { describe, expect, it } from "vitest";
import {
    analyseOptionBytes,
    type BuildModeOptionBytes,
    decodeOcdbg,
    decodeWatchdog,
    effectiveFrom,
    parseMtpjOptionBytes,
    parseSrecOptionBytes,
    splitUserOptByte,
} from "../../src/core/option-bytes.js";

/**
 * Real records from the reference project's build output, which is built from
 * -user_opt_byte=EFFFEA -ocdbg=85. rlink emits S1 (two-byte addresses) for RL78.
 */
const IMAGE = `S00E00004B503437202020206D6F741B
S1050000D80022
S1050002FFFFFA
S10700C0EFFFEA85DB
S9030000FC
`;

function mode(over: Partial<BuildModeOptionBytes> = {}): BuildModeOptionBytes {
    return {
        buildMode: "DefaultBuild",
        uiField: {
            userOptByteEnabled: true,
            ocdbgEnabled: true,
            c0: 0xef,
            c1: 0xff,
            c2: 0xea,
            c3: 0x85,
        },
        additionalOptions: { raw: "", c0: null, c1: null, c2: null, c3: null },
        securityId: "00000000000000000000",
        ...over,
    };
}

describe("parseSrecOptionBytes", () => {
    it("pulls 0xC0-0xC3 out of an S1 image", () => {
        expect(parseSrecOptionBytes(IMAGE)).toEqual({
            c0: 0xef,
            c1: 0xff,
            c2: 0xea,
            c3: 0x85,
        });
    });

    it("ignores records whose checksum does not add up", () => {
        const corrupted = IMAGE.replace("S10700C0EFFFEA85DB", "S10700C0EFFFEA8500");
        expect(parseSrecOptionBytes(corrupted)).toEqual({
            c0: null,
            c1: null,
            c2: null,
            c3: null,
        });
    });

    it("reports nulls when the image carries no option byte section", () => {
        expect(parseSrecOptionBytes("S00E00004B503437202020206D6F741B\nS9030000FC\n")).toEqual({
            c0: null,
            c1: null,
            c2: null,
            c3: null,
        });
    });

    it("reads a three-byte-address S2 image the same way", () => {
        // S2, count 07: 3 address bytes + 3 data bytes + checksum.
        const body = "0700" + "00C0" + "EFFFEA";
        let sum = 0;
        for (let i = 0; i < body.length; i += 2) sum += Number.parseInt(body.slice(i, i + 2), 16);
        const line = `S2${body}${(0xff - (sum & 0xff)).toString(16).padStart(2, "0")}`;
        expect(parseSrecOptionBytes(line)).toMatchObject({ c0: 0xef, c1: 0xff, c2: 0xea });
    });
});

describe("splitUserOptByte", () => {
    it("maps the three bytes onto 0xC0, 0xC1 and 0xC2 in order", () => {
        expect(splitUserOptByte("EFFFEA")).toEqual({ c0: 0xef, c1: 0xff, c2: 0xea });
    });

    it("left-pads a short value, as rlink does", () => {
        expect(splitUserOptByte("EA")).toEqual({ c0: 0x00, c1: 0x00, c2: 0xea });
    });
});

describe("parseMtpjOptionBytes", () => {
    const XML = `<CurrentBuildMode>DefaultBuild</CurrentBuildMode>
<BuildMode-0>DefaultBuild</BuildMode-0>
<LinkOptionUserOptByte-0>True</LinkOptionUserOptByte-0>
<LinkOptionUserOptByteValue-0>FFF3EA</LinkOptionUserOptByteValue-0>
<LinkOptionOcdbg-0>True</LinkOptionOcdbg-0>
<LinkOptionOcdbgValue-0>84</LinkOptionOcdbgValue-0>
<LinkOptionOtherAdditionalOptions-0>-user_opt_byte=EFFFEA -ocdbg=85</LinkOptionOtherAdditionalOptions-0>
<LinkOptionSecurityId-0>00000000000000000000</LinkOptionSecurityId-0>`;

    it("reads both sources for one build mode", () => {
        const { currentBuildMode, modes } = parseMtpjOptionBytes(XML);
        expect(currentBuildMode).toBe("DefaultBuild");
        expect(modes).toHaveLength(1);
        expect(modes[0].uiField).toMatchObject({ c0: 0xff, c1: 0xf3, c2: 0xea, c3: 0x84 });
        expect(modes[0].additionalOptions).toMatchObject({
            c0: 0xef,
            c1: 0xff,
            c2: 0xea,
            c3: 0x85,
        });
    });

    it("treats a self-closing element as unset, not as zero", () => {
        const empty = XML.replace(
            "<LinkOptionOtherAdditionalOptions-0>-user_opt_byte=EFFFEA -ocdbg=85</LinkOptionOtherAdditionalOptions-0>",
            "<LinkOptionOtherAdditionalOptions-0 />",
        );
        expect(parseMtpjOptionBytes(empty).modes[0].additionalOptions.c3).toBeNull();
    });

    it("takes the last of a repeated option, as rlink does", () => {
        const twice = XML.replace(
            "-user_opt_byte=EFFFEA -ocdbg=85",
            "-ocdbg=84 -ocdbg=85 -ocdbg=04",
        );
        expect(parseMtpjOptionBytes(twice).modes[0].additionalOptions.c3).toBe(0x04);
    });

    it("stops at the first missing build mode index", () => {
        expect(parseMtpjOptionBytes("<BuildMode-1>Other</BuildMode-1>").modes).toHaveLength(0);
    });
});

describe("decodeOcdbg", () => {
    it("treats 0x85 as debugging on and recoverable", () => {
        expect(decodeOcdbg(0x85)).toMatchObject({
            onChipDebugEnabled: true,
            eraseFlashOnIdMismatch: true,
            permanentLockRisk: false,
        });
    });

    it("flags 0x84 as a permanent lock risk", () => {
        const decoded = decodeOcdbg(0x84);
        expect(decoded.permanentLockRisk).toBe(true);
        expect(decoded.summary).toMatch(/permanently locked/);
    });

    it("explains why rfp-cli still works when OCD is off", () => {
        const decoded = decodeOcdbg(0x04);
        expect(decoded.onChipDebugEnabled).toBe(false);
        expect(decoded.summary).toMatch(/rfp-cli will still program/);
    });
});

describe("decodeWatchdog", () => {
    // Observed directly on the reference project: 0xFF ran the watchdog, 0xEF did not.
    it("reads bit 4 as the watchdog enable", () => {
        expect(decodeWatchdog(0xff).watchdogEnabled).toBe(true);
        expect(decodeWatchdog(0xef).watchdogEnabled).toBe(false);
    });
});

describe("effectiveFrom", () => {
    it("lets additional options override the UI field", () => {
        expect(effectiveFrom(0x84, 0x85)).toEqual({
            value: 0x85,
            source: "additional options (-option overrides)",
        });
    });

    it("falls back to the UI field, then to the device file", () => {
        expect(effectiveFrom(0x85, null).value).toBe(0x85);
        expect(effectiveFrom(null, null).value).toBeNull();
    });
});

describe("analyseOptionBytes", () => {
    it("passes a project whose sources agree with the image", () => {
        const { findings } = analyseOptionBytes({
            mode: mode(),
            image: { c0: 0xef, c1: 0xff, c2: 0xea, c3: 0x85 },
            imagePath: "reference.mot",
        });
        expect(findings.every((f) => f.severity === "info")).toBe(true);
    });

    /** The state the reference project was actually in before it was consolidated. */
    it("reports every address where the two sources disagree", () => {
        const { findings, effective } = analyseOptionBytes({
            mode: mode({
                uiField: {
                    userOptByteEnabled: true,
                    ocdbgEnabled: true,
                    c0: 0xff,
                    c1: 0xf3,
                    c2: 0xea,
                    c3: 0x84,
                },
                additionalOptions: {
                    raw: "-user_opt_byte=EFFFEA -ocdbg=85",
                    c0: 0xef,
                    c1: 0xff,
                    c2: 0xea,
                    c3: 0x85,
                },
            }),
            image: { c0: 0xef, c1: 0xff, c2: 0xea, c3: 0x85 },
            imagePath: "reference.mot",
        });

        // 0xC0, 0xC1 and 0xC3 differ; 0xC2 is 0xEA on both sides.
        const conflicts = findings.filter((f) => f.message.includes("set twice"));
        expect(conflicts).toHaveLength(3);
        expect(conflicts.some((f) => f.message.includes("0x000C2"))).toBe(false);

        // The additional-options pair is what the device gets.
        expect(effective).toEqual({ c0: 0xef, c1: 0xff, c2: 0xea, c3: 0x85 });

        // And the overridden UI value being a bricking one is still called out.
        expect(
            findings.some(
                (f) => f.severity === "error" && f.message.includes("permanently locks the device"),
            ),
        ).toBe(true);
    });

    it("errors when the image disagrees with the resolved settings", () => {
        const { findings } = analyseOptionBytes({
            mode: mode(),
            image: { c0: 0xef, c1: 0xff, c2: 0xea, c3: 0x04 },
            imagePath: "reference.mot",
        });
        expect(
            findings.some((f) => f.severity === "error" && f.message.includes("older than")),
        ).toBe(true);
    });

    it("warns rather than errors when on-chip debug is simply off", () => {
        const { findings } = analyseOptionBytes({
            mode: mode({
                uiField: {
                    userOptByteEnabled: true,
                    ocdbgEnabled: true,
                    c0: 0xef,
                    c1: 0xff,
                    c2: 0xea,
                    c3: 0x04,
                },
            }),
            image: { c0: 0xef, c1: 0xff, c2: 0xea, c3: 0x04 },
            imagePath: "reference.mot",
        });
        expect(findings.some((f) => f.severity === "error")).toBe(false);
        expect(findings.some((f) => f.message.includes("cannot connect"))).toBe(true);
    });

    it("says so when there is no image to check against", () => {
        const { findings } = analyseOptionBytes({ mode: mode(), image: null, imagePath: null });
        expect(findings.some((f) => f.message.includes("not what is on the device"))).toBe(true);
    });
});
