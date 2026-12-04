/**
 * RL78 option bytes: what is actually in the image, what the project asks for,
 * and whether those two agree.
 *
 * Why this needs a tool of its own. A real RL78/G13 project was carrying two
 * different answers at once (measured 2026-08-06):
 *
 *     <LinkOptionUserOptByteValue-0>FFF3EA</...>   UI field   -> watchdog ENABLED
 *     <LinkOptionOcdbgValue-0>84</...>             UI field   -> OCD, no erase
 *     <LinkOptionOtherAdditionalOptions-0>-user_opt_byte=EFFFEA -ocdbg=85</...>
 *
 * Both end up on the rlink command line, and the later one wins, so the image was
 * built from the additional-options pair. Nothing reported the disagreement: the
 * build succeeded, the UI showed one thing and the chip got another. 0x84 is the
 * value that permanently locks the device when the security ID does not match --
 * being one edit away from shipping it, with the UI displaying it as the setting,
 * is not a state anything should be in quietly.
 *
 * The bit decoding here is deliberately narrow. 0xC3 is decoded in full because
 * it is documented in this repo; 0xC0 bit 4 is
 * decoded because it was observed directly (0xFF watchdog running, 0xEF not).
 * The frequency and LVD fields of 0xC1/0xC2 are reported raw and referred to the
 * device manual rather than decoded from memory -- a confidently wrong clock
 * decode is exactly the class of answer this tool exists to prevent.
 */

/** Where the user option bytes and the OCD control value live in the image. */
export const OPTION_BYTE_ADDRESSES = {
    c0: 0x000c0,
    c1: 0x000c1,
    c2: 0x000c2,
    c3: 0x000c3,
} as const;

export interface OptionByteSet {
    /** Watchdog timer operation setting, address 0x000C0. */
    c0: number | null;
    /** LVD setting, address 0x000C1. */
    c1: number | null;
    /** Flash operation mode and high-speed OCO frequency, address 0x000C2. */
    c2: number | null;
    /** On-chip debug control value, address 0x000C3. */
    c3: number | null;
}

const EMPTY: OptionByteSet = { c0: null, c1: null, c2: null, c3: null };

/* ------------------------------------------------------------------ image -- */

/**
 * Pull addresses 0xC0-0xC3 out of a Motorola S-record image.
 *
 * Handles S1/S2/S3 (2/3/4-byte addresses); rlink emits S1 for RL78. Records whose
 * checksum does not add up are skipped rather than trusted, because the whole
 * point of reading the image is that it is the authoritative copy.
 */
export function parseSrecOptionBytes(text: string): OptionByteSet {
    const wanted = new Map<number, number>();
    const addressBytes: Record<string, number> = { "1": 2, "2": 3, "3": 4 };

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.length < 4 || line[0] !== "S") continue;
        const width = addressBytes[line[1]];
        if (width === undefined) continue;

        const count = Number.parseInt(line.slice(2, 4), 16);
        if (Number.isNaN(count)) continue;
        // count covers address + data + checksum, each two hex characters.
        const body = line.slice(2, 4 + count * 2);
        if (body.length !== (count + 1) * 2) continue;

        let sum = 0;
        for (let i = 0; i < body.length; i += 2) sum += Number.parseInt(body.slice(i, i + 2), 16);
        if ((sum & 0xff) !== 0xff) continue;

        const address = Number.parseInt(line.slice(4, 4 + width * 2), 16);
        const data = line.slice(4 + width * 2, 4 + count * 2 - 2);
        for (let i = 0; i * 2 < data.length; i++) {
            const at = address + i;
            if (at >= OPTION_BYTE_ADDRESSES.c0 && at <= OPTION_BYTE_ADDRESSES.c3) {
                wanted.set(at, Number.parseInt(data.slice(i * 2, i * 2 + 2), 16));
            }
        }
    }

    return {
        c0: wanted.get(OPTION_BYTE_ADDRESSES.c0) ?? null,
        c1: wanted.get(OPTION_BYTE_ADDRESSES.c1) ?? null,
        c2: wanted.get(OPTION_BYTE_ADDRESSES.c2) ?? null,
        c3: wanted.get(OPTION_BYTE_ADDRESSES.c3) ?? null,
    };
}

/* ---------------------------------------------------------------- project -- */

export interface BuildModeOptionBytes {
    buildMode: string;
    /** The [Link Options] -> user option byte / on-chip debug fields. */
    uiField: { userOptByteEnabled: boolean; ocdbgEnabled: boolean } & OptionByteSet;
    /** -user_opt_byte / -ocdbg typed into "Other additional options". */
    additionalOptions: OptionByteSet & { raw: string };
    securityId: string | null;
}

const USER_OPT_BYTE_OPTION = /-user_opt_byte\s*=\s*([0-9a-f]{1,6})/gi;
const OCDBG_OPTION = /-ocdbg\s*=\s*([0-9a-f]{1,2})/gi;

/** Split a -user_opt_byte value into 0xC0/0xC1/0xC2. Short values are left-padded. */
export function splitUserOptByte(hex: string): Pick<OptionByteSet, "c0" | "c1" | "c2"> {
    const padded = hex.padStart(6, "0");
    return {
        c0: Number.parseInt(padded.slice(0, 2), 16),
        c1: Number.parseInt(padded.slice(2, 4), 16),
        c2: Number.parseInt(padded.slice(4, 6), 16),
    };
}

/**
 * The last occurrence wins, matching rlink: repeating an option on the command
 * line overrides the earlier one, which is precisely how the UI field lost to the
 * additional-options text in the case above.
 */
function lastMatch(text: string, pattern: RegExp): string | null {
    let found: string | null = null;
    pattern.lastIndex = 0;
    for (;;) {
        const m = pattern.exec(text);
        if (!m) break;
        found = m[1];
    }
    return found;
}

function element(xml: string, tag: string): string | null {
    // Self-closing (<Tag />) is how CS+ writes an empty value; that is "not set",
    // which must not be confused with a value of 0.
    if (new RegExp(`<${tag}\\s*/>`).test(xml)) return "";
    const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
    return m ? m[1] : null;
}

export function parseMtpjOptionBytes(xml: string): {
    currentBuildMode: string | null;
    modes: BuildModeOptionBytes[];
} {
    const currentBuildMode = element(xml, "CurrentBuildMode");
    const modes: BuildModeOptionBytes[] = [];

    for (let index = 0; ; index++) {
        const name = element(xml, `BuildMode-${index}`);
        if (name === null) break;

        const uiValue = element(xml, `LinkOptionUserOptByteValue-${index}`) ?? "";
        const uiOcdbg = element(xml, `LinkOptionOcdbgValue-${index}`) ?? "";
        const extra = element(xml, `LinkOptionOtherAdditionalOptions-${index}`) ?? "";

        const extraUser = lastMatch(extra, USER_OPT_BYTE_OPTION);
        const extraOcdbg = lastMatch(extra, OCDBG_OPTION);

        modes.push({
            buildMode: name,
            uiField: {
                userOptByteEnabled: element(xml, `LinkOptionUserOptByte-${index}`) === "True",
                ocdbgEnabled: element(xml, `LinkOptionOcdbg-${index}`) === "True",
                ...(uiValue ? splitUserOptByte(uiValue) : { c0: null, c1: null, c2: null }),
                c3: uiOcdbg ? Number.parseInt(uiOcdbg, 16) : null,
            },
            additionalOptions: {
                raw: extra,
                ...(extraUser ? splitUserOptByte(extraUser) : { c0: null, c1: null, c2: null }),
                c3: extraOcdbg ? Number.parseInt(extraOcdbg, 16) : null,
            },
            securityId: element(xml, `LinkOptionSecurityId-${index}`),
        });
    }

    return { currentBuildMode, modes };
}

/* ----------------------------------------------------------------- decode -- */

export interface OcdbgDecode {
    value: number;
    onChipDebugEnabled: boolean;
    eraseFlashOnIdMismatch: boolean;
    /** 0x84-style: debugging on, erase off -- an ID mismatch bricks the part. */
    permanentLockRisk: boolean;
    summary: string;
}

/**
 * Address 0x000C3. bit 7 enables on-chip debugging; bit 0 chooses what happens
 * when the security ID does not match. Both were confirmed on hardware: with
 * bit 7 clear the CS+ debugger cannot connect while rfp-cli still programs the
 * part happily, because flash programming mode does not need OCD.
 */
export function decodeOcdbg(value: number): OcdbgDecode {
    const enabled = (value & 0x80) !== 0;
    const erase = (value & 0x01) !== 0;
    const risk = enabled && !erase;
    return {
        value,
        onChipDebugEnabled: enabled,
        eraseFlashOnIdMismatch: erase,
        permanentLockRisk: risk,
        summary: enabled
            ? erase
                ? "On-chip debug enabled; flash is erased if the security ID does not match, " +
                  "so a mismatch is recoverable. This is the safe setting (0x85)."
                : "On-chip debug enabled and flash is NOT erased on a security ID mismatch. " +
                  "If the ID ever fails to match, the device is permanently locked with no " +
                  "way back. Use 0x85 instead of 0x84 unless you specifically need this."
            : "On-chip debug disabled. rfp-cli will still program the device (flash " +
              "programming mode does not need OCD) but the CS+ debugger cannot connect. " +
              "Set -ocdbg=85 and reprogram with rfp-cli to enable it.",
    };
}

export interface WatchdogDecode {
    value: number;
    /** bit 4 (WDTON). Observed directly: 0xFF ran the watchdog, 0xEF did not. */
    watchdogEnabled: boolean;
    summary: string;
}

export function decodeWatchdog(value: number): WatchdogDecode {
    const enabled = (value & 0x10) !== 0;
    return {
        value,
        watchdogEnabled: enabled,
        summary: enabled
            ? "Watchdog timer enabled (0x000C0 bit 4 set). The program must refresh it or " +
              "the device resets. See the device manual for the overflow period bits."
            : "Watchdog timer disabled (0x000C0 bit 4 clear).",
    };
}

/* ---------------------------------------------------------------- analyse -- */

export interface OptionByteFinding {
    severity: "error" | "warning" | "info";
    message: string;
}

function hex(value: number | null, digits = 2): string {
    return value === null
        ? "(not set)"
        : `0x${value.toString(16).toUpperCase().padStart(digits, "0")}`;
}

/**
 * The effective value for one address, and why.
 *
 * Priority is rlink's, from the CC-RL manual (-USER_OPT_BYTE / -OCDBG):
 * command-line option > assembly source .option_byte section > device file.
 * Both the UI field and the additional-options text become command-line options,
 * and CS+ emits the UI field first, so a duplicate in additional options wins.
 */
export function effectiveFrom(
    ui: number | null,
    extra: number | null,
): { value: number | null; source: string } {
    if (extra !== null) return { value: extra, source: "additional options (-option overrides)" };
    if (ui !== null) return { value: ui, source: "link option UI field" };
    return { value: null, source: "device file default or an assembly .option_byte section" };
}

export function analyseOptionBytes(input: {
    mode: BuildModeOptionBytes;
    image: OptionByteSet | null;
    imagePath: string | null;
}): { findings: OptionByteFinding[]; effective: OptionByteSet } {
    const { mode, image } = input;
    const findings: OptionByteFinding[] = [];
    const effective: OptionByteSet = { ...EMPTY };

    for (const key of ["c0", "c1", "c2", "c3"] as const) {
        const ui = mode.uiField[key];
        const extra = mode.additionalOptions[key];
        const chosen = effectiveFrom(ui, extra);
        effective[key] = chosen.value;

        if (ui !== null && extra !== null && ui !== extra) {
            findings.push({
                severity: "error",
                message:
                    `Address 0x000${key.toUpperCase()} is set twice and the two disagree: the ` +
                    `link option UI field says ${hex(ui)}, "Other additional options" says ` +
                    `${hex(extra)}. Both reach rlink and the later one wins, so the device gets ` +
                    `${hex(extra)} while the UI displays ${hex(ui)}. Delete one of them.`,
            });
        }
    }

    if (effective.c3 !== null) {
        const ocd = decodeOcdbg(effective.c3);
        if (ocd.permanentLockRisk) {
            findings.push({
                severity: "error",
                message: `On-chip debug control value is ${hex(effective.c3)}. ${ocd.summary}`,
            });
        } else if (!ocd.onChipDebugEnabled) {
            findings.push({ severity: "warning", message: ocd.summary });
        }
    }

    // The UI value is what a person reads in the Property panel. If it is a value
    // that would brick the part, say so even when something else currently
    // overrides it -- deleting the override is a one-line edit.
    if (
        mode.uiField.c3 !== null &&
        mode.uiField.c3 !== effective.c3 &&
        decodeOcdbg(mode.uiField.c3).permanentLockRisk
    ) {
        findings.push({
            severity: "error",
            message:
                `The link option UI field holds ${hex(mode.uiField.c3)} for the on-chip debug ` +
                "control value, which permanently locks the device on a security ID mismatch. " +
                "It is currently overridden, so nothing is wrong with the built image -- but " +
                "removing the override would ship it. Change the field itself to 85.",
        });
    }

    if (image) {
        for (const key of ["c0", "c1", "c2", "c3"] as const) {
            if (image[key] === null) {
                findings.push({
                    severity: "warning",
                    message:
                        `The image has no data at address 0x000${key.toUpperCase()}, so the ` +
                        "device file default will be used. Nothing here can tell you what that is.",
                });
                continue;
            }
            if (effective[key] !== null && image[key] !== effective[key]) {
                findings.push({
                    severity: "error",
                    message:
                        `The image holds ${hex(image[key])} at 0x000${key.toUpperCase()} but the ` +
                        `project settings resolve to ${hex(effective[key])}. The image is older ` +
                        "than the settings, or something outside these fields (an assembly " +
                        ".option_byte section) is setting it. Rebuild and check again.",
                });
            }
        }
    } else {
        findings.push({
            severity: "info",
            message:
                "No image was read, so this is what the project asks for, not what is on the " +
                "device. Build first, or point imagePath at the .mot, to confirm.",
        });
    }

    if (findings.length === 0) {
        findings.push({
            severity: "info",
            message: "Option byte settings are consistent between the project and the image.",
        });
    }

    return { findings, effective };
}
