import { describe, expect, it } from "vitest";
import {
    DMAC_VOCABULARIES,
    dmacCreateRegisterWrites,
    dmacIsOn,
    hasDmac,
    switchDmacOff,
    switchDmacOn,
} from "../../src/core/dmac-enable.js";

/**
 * The project payload is half-escaped, so these fixtures are escaped too: a test
 * written against unescaped XML would pass while the real writer matched
 * nothing.
 */
const PROJECT =
    `<Project><CodeGenerator>&lt;SETTING&gt;\n` +
    `    &lt;PORT HelpID="port" SetFlag="True"&gt;&lt;/PORT&gt;\n` +
    `    &lt;DMAC HelpID="dmac" SetFlag="False"&gt;&lt;/DMAC&gt;\n` +
    `  &lt;/SETTING&gt;\n` +
    `  &lt;FUNCTION&gt;\n` +
    `    &lt;R_DMAC0_Create UserName="R_DMAC0_Create" LibName="R_DMACn_Create" InUse="2" /&gt;\n` +
    `    &lt;R_DMAC0_Start UserName="R_DMAC0_Start" LibName="R_DMACn_Start" InUse="2" /&gt;\n` +
    `    &lt;R_DMAC0_Stop UserName="R_DMAC0_Stop" LibName="R_DMACn_Stop" InUse="2" /&gt;\n` +
    `    &lt;R_DMAC0_Set_SoftwareTriggerOn UserName="R_DMAC0_Set_SoftwareTriggerOn" ` +
    `LibName="R_DMACn_Set_SoftwareTriggerOn" InUse="2" /&gt;\n` +
    `    &lt;R_DMAC1_Create UserName="R_DMAC1_Create" LibName="R_DMACn_Create" InUse="2" /&gt;\n` +
    `  &lt;/FUNCTION&gt;</CodeGenerator></Project>`;

const NO_DMAC = PROJECT.replace(/&lt;DMAC[\s\S]*?&lt;\/DMAC&gt;\n/, "");

describe("finding DMAC in a project", () => {
    it("sees the node through the escaping the payload is stored with", () => {
        expect(hasDmac(PROJECT)).toBe(true);
        expect(dmacIsOn(PROJECT)).toBe(false);
    });

    it("reports a part that does not carry it, which is not a failure", () => {
        expect(hasDmac(NO_DMAC)).toBe(false);
        const result = switchDmacOn(NO_DMAC, DMAC_VOCABULARIES[0]);
        expect(result.text).toBe(NO_DMAC);
        expect(result.settingsBlock).toBeNull();
    });
});

describe("switching a channel on", () => {
    it("flips the node, the four usage flags, and inserts the switch", () => {
        const result = switchDmacOn(PROJECT, DMAC_VOCABULARIES[0]);
        expect(result.setFlag).toBe(true);
        expect(result.functionsInUse).toBe(4);
        expect(result.settingsBlock).toBe("inserted");
        expect(result.text).toContain('&lt;DMAC HelpID="dmac" SetFlag="True"&gt;');
        expect(result.text).toContain('&lt;setting name="Operation" value="used" /&gt;');
    });

    it("leaves another channel's flags alone", () => {
        // DMA1 is present and unused on this fixture; switching DMA0 on must not
        // claim it, or the project asks for a transfer nobody configured.
        const result = switchDmacOn(PROJECT, DMAC_VOCABULARIES[0]);
        expect(result.text).toContain(
            'R_DMAC1_Create UserName="R_DMAC1_Create" ' + 'LibName="R_DMACn_Create" InUse="2"',
        );
    });

    it("puts the block inside SETTING, where the GUI keeps its own", () => {
        const result = switchDmacOn(PROJECT, DMAC_VOCABULARIES[0]);
        const block = result.text.indexOf("&lt;DMA0&gt;");
        expect(block).toBeGreaterThan(-1);
        expect(block).toBeLessThan(result.text.indexOf("&lt;/SETTING&gt;"));
    });

    it("replaces a previous vocabulary rather than stacking words on it", () => {
        // The caller tries vocabularies in turn. If the first attempt's words
        // stayed behind, every part would end up carrying all three -- which is
        // exactly what trying them one at a time exists to avoid.
        const first = switchDmacOn(PROJECT, DMAC_VOCABULARIES[0]).text;
        const second = switchDmacOn(first, DMAC_VOCABULARIES[1]);
        expect(second.settingsBlock).toBe("replaced");
        expect(second.text).toContain('&lt;setting name="MODULE_USED" value="true" /&gt;');
        expect(second.text).not.toContain('name="Operation"');
        expect(second.text.match(/&lt;DMA0&gt;/g)).toHaveLength(1);
    });

    it("flips the flags on a freshly created project too, where they are empty", () => {
        // A project CS+ has just created writes InUse=""; one it has loaded and
        // saved writes InUse="2". Both mean not in use. The earlier sweep only
        // ever saw "2" because it patched after an enable attempt had normalised
        // them, so a writer matching only "2" changes nothing here and still
        // reports success.
        const fresh = PROJECT.replace(/InUse="2"/g, 'InUse=""');
        const result = switchDmacOn(fresh, DMAC_VOCABULARIES[0]);
        expect(result.functionsInUse).toBe(4);
        expect(result.text).toContain(
            'R_DMAC0_Create UserName="R_DMAC0_Create" ' + 'LibName="R_DMACn_Create" InUse="1"',
        );
    });

    it("does not touch a function already in use", () => {
        const on = PROJECT.replace(/InUse="2"/g, 'InUse="1"');
        expect(switchDmacOn(on, DMAC_VOCABULARIES[0]).functionsInUse).toBe(0);
    });

    it("says nothing changed when it was already on", () => {
        const once = switchDmacOn(PROJECT, DMAC_VOCABULARIES[0]).text;
        const again = switchDmacOn(once, DMAC_VOCABULARIES[0]);
        expect(dmacIsOn(once)).toBe(true);
        expect(again.setFlag).toBe(false);
        expect(again.functionsInUse).toBe(0);
    });

    it("writes no addresses, which are values for one part only", () => {
        for (const vocabulary of DMAC_VOCABULARIES) {
            const text = switchDmacOn(PROJECT, vocabulary).text;
            expect(text).not.toMatch(/SFRAddress|RAM_address|0x000fff1e/i);
        }
    });
});

describe("switching it back off", () => {
    it("undoes the node, the flags and the block", () => {
        const on = switchDmacOn(PROJECT, DMAC_VOCABULARIES[0]).text;
        const off = switchDmacOff(on);
        expect(off.setFlag).toBe(true);
        expect(off.functionsInUse).toBe(4);
        expect(dmacIsOn(off.text)).toBe(false);
        expect(off.text).not.toContain('name="Operation"');
        expect(off.text).toContain(
            'R_DMAC0_Create UserName="R_DMAC0_Create" ' + 'LibName="R_DMACn_Create" InUse="2"',
        );
    });

    it("changes nothing on a project that never had it on", () => {
        const off = switchDmacOff(PROJECT);
        expect(off.functionsInUse).toBe(0);
        expect(off.settingsBlock).toBeNull();
    });
});

describe("deciding whether the vocabulary took", () => {
    const configured = `
void R_DMAC0_Create(void)
{
    DRC0 = _00_DMA_OPERATION_DISABLE;
    DMAMK0 = 1U; /* disable INTDMA0 interrupt */
    DMC0 = _00_DMA_TRANSFER_DIR_SFR2RAM | _00_DMA_DATA_SIZE_8;
    R_DMAC0_Create_UserInit();
}
`;
    const ignored = `
void R_DMAC0_Create(void)
{
    /* nothing here: the switch was spelled in words this part does not use */
}
`;

    it("counts the register writes, since both cases compile and both build", () => {
        expect(dmacCreateRegisterWrites(configured)).toHaveLength(3);
        expect(dmacCreateRegisterWrites(ignored)).toHaveLength(0);
    });

    it("does not count the UserInit call as configuration", () => {
        expect(dmacCreateRegisterWrites(configured).join(" ")).not.toContain("UserInit");
    });

    it("returns nothing when the driver has no such channel", () => {
        expect(dmacCreateRegisterWrites(configured, "DMA2")).toHaveLength(0);
    });
});
