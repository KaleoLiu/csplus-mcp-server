/**
 * Switching DMAC on, which no other peripheral needs.
 *
 * WHY THIS EXISTS
 *
 *   Every other Code Generator peripheral is switched on through the engine:
 *   `SetModuleUse(name, True)` gives it a macro, the macro is a WinForms form,
 *   and the form's controls are what `csplus_peripheral_controls` reads. DMAC
 *   has no macro and no controls -- not before configuration and not after, on a
 *   project the CS+ GUI itself configured. So neither route reaches it, and
 *   `csplus_enable_peripheral` reports it as failed however it is asked.
 *
 *   What the GUI actually changes is three things in the project file, none of
 *   which needs a macro:
 *
 *       <DMAC SetFlag>          False -> True
 *       R_DMAC*_Create InUse    2 (present, unused) -> 1 (in use)
 *       <DMA0> settings block   absent -> a switch
 *
 * THE THREE VOCABULARIES
 *
 *   The switch is not spelled the same way on every part, and nothing reports a
 *   mismatch. Written with the wrong words, the project saves, generates,
 *   compiles, and produces an `R_DMAC0_Create` with an empty body -- a driver
 *   that configures nothing, in a build that reports success. That cost three
 *   families a week of being recorded as "unresolved".
 *
 *       Operation = used                  G13, G13 second stem, G12, I1A, G13A
 *       MODULE_USED = true                L12, F12
 *       DMA_MODULE_USED = true            G1A
 *
 *   (the same divergence ADC shows as `AD_convertion` against `ADC_USED` against
 *   `ADC_UNUSE`.) Writing all three at once does work -- measured on one part of
 *   each -- because a part ignores words it does not know. It is not what this
 *   does, because the ignored keys are kept in the file rather than dropped, and
 *   a stored value that means nothing today is the exact shape of the traps this
 *   project keeps finding. So the caller tries them in turn instead, most common
 *   first, and keeps the one that generates.
 *
 * WHAT IS DELIBERATELY NOT WRITTEN
 *
 *   No addresses. A GUI-made project carries `SFRAddress = "ADCR - 0x000fff1e"`
 *   and `RAM_address = "0Xffed0"`, which are values for one part; copied to
 *   another they would be accepted, would compile, and would point the transfer
 *   somewhere else. They are not needed: the engine fills in its own defaults,
 *   and the switch alone produces the same ten register writes a GUI-made
 *   project has. Anything beyond the switch is the caller's to set deliberately,
 *   with csplus_set_peripheral_config.
 *
 * The payload is stored half-escaped, so this patches escaped text directly for
 * the reasons peripheral-write.ts sets out: what CS+ wrote stays byte-identical,
 * and a diff shows only what changed.
 */

/** One way of spelling "this DMA channel is in use". */
export interface DmacVocabulary {
    /** The switch key, which is also how the measurements refer to it. */
    name: string;
    settings: Record<string, string>;
}

/**
 * Ordered by how many families use each, so the common case costs one attempt.
 * A part not on the list is not a reason to stop: the caller tries all three and
 * says which one worked, so a new family reports its vocabulary rather than
 * needing this list edited first.
 */
export const DMAC_VOCABULARIES: readonly DmacVocabulary[] = [
    { name: "Operation", settings: { Operation: "used" } },
    { name: "MODULE_USED", settings: { MODULE_USED: "true", MODULE_UNUSE: "false" } },
    {
        name: "DMA_MODULE_USED",
        settings: { DMA_MODULE_USED: "true", DMA_MODULE_UNUSE: "false" },
    },
];

/** `&lt;DMAC ... SetFlag="anything"&gt;`, whatever the current value is. */
const DMAC_NODE = /(&lt;DMAC\b[^&]*?SetFlag=")([^"]*)(")/;

/**
 * The channel's driver entry points, as the set the GUI flips -- see
 * docs/rl78-dmac.md.
 */
const CHANNEL_FUNCTIONS = "(?:Create|Start|Stop|Set_SoftwareTriggerOn)";

/**
 * "Not in use", which is spelled two ways depending on how far the project has
 * been through the engine. A freshly created project has `InUse=""`; one that
 * CS+ has loaded and saved has `InUse="2"` ("the device has this function and
 * the project does not use it"). Only `"1"` is in use.
 *
 * Matching just `"2"` is a mistake that hides: the earlier sweep patched after
 * an enable attempt, so the value had always been normalised to `2` by the time
 * it looked, and a writer that runs before one silently changes nothing while
 * reporting success. Empty must be accepted, and `"1"` must not be touched.
 */
const NOT_IN_USE = "(?:2|)";

export interface DmacSwitchResult {
    text: string;
    /** What actually changed, for a caller that has to report it honestly. */
    setFlag: boolean;
    functionsInUse: number;
    settingsBlock: "inserted" | "replaced" | null;
}

/** Does this project have a DMAC node at all? Absent means the part has none. */
export function hasDmac(projectText: string): boolean {
    return DMAC_NODE.test(projectText);
}

/** Is DMAC already switched on -- so a caller can tell "on" from "we turned it on"? */
export function dmacIsOn(projectText: string): boolean {
    return DMAC_NODE.exec(projectText)?.[2] === "True";
}

/**
 * A `<DMAn>` block that carries settings.
 *
 * The channel name appears more than once in the payload -- once in the
 * interrupt list, once among the driver functions, once here -- so the pattern
 * requires a `setting` inside it. Matching the first `<DMA0>` instead would
 * rewrite the interrupt entry.
 */
function settingsBlockPattern(channel: string): RegExp {
    return new RegExp(
        `&lt;${channel}&gt;(?:(?!&lt;\\/${channel}&gt;)[\\s\\S])*?` +
            `&lt;setting[\\s\\S]*?&lt;\\/${channel}&gt;`,
    );
}

/** The escaped settings block, in the shape and indentation CS+ writes. */
function settingsBlock(channel: string, settings: Record<string, string>): string {
    const lines = Object.entries(settings)
        .map(([key, value]) => `      &lt;setting name="${key}" value="${value}" /&gt;`)
        .join("\n");
    return `&lt;${channel}&gt;\n${lines}\n    &lt;/${channel}&gt;`;
}

/**
 * Write one vocabulary's switch for one channel, replacing any block already
 * there so a caller can try the next vocabulary without the previous one's words
 * left behind.
 *
 * Returns the text unchanged, with every field false or null, when the project
 * has no DMAC node -- that is a part without the peripheral, not a failure.
 */
export function switchDmacOn(
    projectText: string,
    vocabulary: DmacVocabulary,
    channel = "DMA0",
): DmacSwitchResult {
    if (!hasDmac(projectText)) {
        return { text: projectText, setFlag: false, functionsInUse: 0, settingsBlock: null };
    }

    let text = projectText;
    let setFlag = false;
    text = text.replace(DMAC_NODE, (_whole, head: string, current: string, tail: string) => {
        if (current !== "True") setFlag = true;
        return `${head}True${tail}`;
    });

    let functionsInUse = 0;
    const channelIndex = channel.replace(/^DMA/, "");
    const usage = new RegExp(
        `(R_DMAC${channelIndex}_${CHANNEL_FUNCTIONS} UserName="[^"]*" LibName="[^"]*" InUse=")` +
            `${NOT_IN_USE}(")`,
        "g",
    );
    text = text.replace(usage, (_whole, head: string, tail: string) => {
        functionsInUse += 1;
        return `${head}1${tail}`;
    });

    const block = settingsBlock(channel, vocabulary.settings);
    const existing = settingsBlockPattern(channel);
    let placement: DmacSwitchResult["settingsBlock"];
    if (existing.test(text)) {
        text = text.replace(existing, block);
        placement = "replaced";
    } else {
        // At the end of the SETTING block, which is where the GUI's own copy
        // sits and where it was measured to generate correctly.
        const end = text.indexOf("&lt;/SETTING&gt;");
        if (end < 0) {
            return { text: projectText, setFlag: false, functionsInUse: 0, settingsBlock: null };
        }
        text = text.slice(0, end) + block + text.slice(end);
        placement = "inserted";
    }

    return { text, setFlag, functionsInUse, settingsBlock: placement };
}

/**
 * Switch the channel back off: the node, the usage flags, and the settings
 * block, in the state a project that never used DMAC is in.
 *
 * Symmetry matters more here than it looks. `csplus_enable_peripheral` switches
 * peripherals off through the engine, which has no handle on DMAC at all -- so
 * without this, `enable: false` would report success for DMAC and change
 * nothing, which is the shape of failure this whole file exists to stop.
 */
export function switchDmacOff(projectText: string, channel = "DMA0"): DmacSwitchResult {
    if (!hasDmac(projectText)) {
        return { text: projectText, setFlag: false, functionsInUse: 0, settingsBlock: null };
    }

    let text = projectText;
    let setFlag = false;
    text = text.replace(DMAC_NODE, (_whole, head: string, current: string, tail: string) => {
        if (current === "True") setFlag = true;
        return `${head}False${tail}`;
    });

    let functionsInUse = 0;
    const channelIndex = channel.replace(/^DMA/, "");
    const usage = new RegExp(
        `(R_DMAC${channelIndex}_${CHANNEL_FUNCTIONS} UserName="[^"]*" LibName="[^"]*" InUse=")1(")`,
        "g",
    );
    text = text.replace(usage, (_whole, head: string, tail: string) => {
        functionsInUse += 1;
        return `${head}2${tail}`;
    });

    const existing = settingsBlockPattern(channel);
    const hadBlock = existing.test(text);
    if (hadBlock) text = text.replace(existing, `&lt;${channel}&gt;\n    &lt;/${channel}&gt;`);

    return { text, setFlag, functionsInUse, settingsBlock: hadBlock ? "replaced" : null };
}

/**
 * How many registers the generated `R_DMAC<n>_Create` writes.
 *
 * This is the only honest test that a vocabulary took. The project saves either
 * way, `r_cg_dmac.c` is written either way with all eight functions in it, and
 * the build succeeds either way -- the single difference between a configured
 * channel and an ignored one is whether this function's body is empty.
 */
export function dmacCreateRegisterWrites(driverSource: string, channel = "DMA0"): string[] {
    const index = channel.replace(/^DMA/, "");
    const at = driverSource.indexOf(`void R_DMAC${index}_Create(void)`);
    if (at < 0) return [];
    const open = driverSource.indexOf("{", at);
    if (open < 0) return [];

    let depth = 0;
    for (let i = open; i < driverSource.length; i++) {
        if (driverSource[i] === "{") depth++;
        else if (driverSource[i] === "}" && --depth === 0) {
            return driverSource
                .slice(open + 1, i)
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => /^\w+\s*=/.test(line));
        }
    }
    return [];
}
