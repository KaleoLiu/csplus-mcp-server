import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
    countSettings,
    flattenSettings,
    PeripheralConfigError,
    parseCodeGeneratorConfig,
    resolvePeripheral,
} from "../../src/core/peripheral-config.js";

/** Escape a payload the way CS+ stores it inside the .mtpj. */
const escapeXml = (xml: string) =>
    xml.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const PAYLOAD = `<RL78G13>
  <VAR>
    <fCLK Name="fCLK" Value="32" />
  </VAR>
  <DIR>
    <PIN><CGC><X1 Port="P121" /></CGC></PIN>
  </DIR>
  <MACRO>
    <CGC Prepared="true" SetFlag="True" NeedRefresh="False">
      <CGC MacroName="CGC" />
    </CGC>
    <TAU SetFlag="True" HelpID="timer" NeedRefresh="False">
      <TAU0 MacroName="TAU" />
    </TAU>
    <WDT Prepared="true" SetFlag="False" HelpID="watchdogtimer" NeedRefresh="False">
      <WDT MacroName="WDT" />
    </WDT>
    <Serial SetFlag="" HelpID="serial" NeedRefresh="False">
      <SAU0 MacroName="SAU" />
      <Channel0 UART="0" Channel="0" />
    </Serial>
  </MACRO>
  <SETTING>
    <CGC>
      <setting name="VDD" value="VDD5" />
    </CGC>
    <TAU0>
      <Channel0>
        <setting name="ChannelFunction" value="1" />
        <TAUInterval0>
          <setting name="Interval_value" value="500" />
        </TAUInterval0>
      </Channel0>
    </TAU0>
    <WDT>
      <setting name="Operation" value="unused" />
      <setting name="Overflow_time" value="7" />
    </WDT>
  </SETTING>
</RL78G13>`;

const MTPJ = `<CubeSuiteProject><CodeGeneratorData>${escapeXml(PAYLOAD)}</CodeGeneratorData></CubeSuiteProject>`;

describe("parseCodeGeneratorConfig", () => {
    const config = parseCodeGeneratorConfig(MTPJ);

    it("takes the device family from the payload's root tag", () => {
        expect(config.deviceFamily).toBe("RL78G13");
    });

    it("reads every declaration with its SetFlag state", () => {
        expect(config.declarations.map((d) => [d.name, d.setFlag, d.configured])).toEqual([
            ["CGC", "True", true],
            ["TAU", "True", true],
            ["WDT", "False", false],
            ["Serial", "", false],
        ]);
    });

    it("does not mistake a declaration's children for peripherals", () => {
        // Only elements carrying SetFlag are peripherals; MacroName children are not.
        expect(config.declarations.map((d) => d.name)).not.toContain("SAU0");
        expect(config.declarations.find((d) => d.name === "Serial")?.children).toEqual([
            "SAU0",
            "Channel0",
        ]);
    });

    it("assigns nested settings to the innermost group, not the parent", () => {
        // The bug this pins: stripping every <setting> in the subtree up front
        // gave a parent all its descendants' values and left the children empty.
        const tau = config.settings.TAU0;
        expect(Object.keys(tau.values)).toEqual([]);
        expect(tau.groups.Channel0.values).toEqual({ ChannelFunction: "1" });
        expect(tau.groups.Channel0.groups.TAUInterval0.values).toEqual({
            Interval_value: "500",
        });
    });

    it("counts settings across the whole subtree", () => {
        expect(countSettings(config.settings.TAU0)).toBe(2);
        expect(countSettings(config.settings.WDT)).toBe(2);
    });

    it("flattens nested groups to dotted paths", () => {
        expect(flattenSettings(config.settings.TAU0)).toEqual({
            "Channel0.ChannelFunction": "1",
            "Channel0.TAUInterval0.Interval_value": "500",
        });
    });

    it("has no settings entry for a peripheral that was never configured", () => {
        expect(config.settings.Serial).toBeUndefined();
    });

    it("reports each block's size", () => {
        expect(config.blockSizes.MACRO).toBeGreaterThan(0);
        expect(config.blockSizes.SETTING).toBeGreaterThan(0);
    });

    it("refuses a project with no Code Generator payload", () => {
        expect(() => parseCodeGeneratorConfig("<CubeSuiteProject/>")).toThrow(
            PeripheralConfigError,
        );
    });
});

describe("resolvePeripheral", () => {
    const config = parseCodeGeneratorConfig(MTPJ);

    it("bridges the MACRO/SETTING name mismatch (TAU declares, TAU0 stores)", () => {
        const byDeclaration = resolvePeripheral(config, "TAU");
        expect(byDeclaration.settingsKey).toBe("TAU0");
        expect(byDeclaration.declaration?.name).toBe("TAU");
    });

    it("also accepts the settings key directly", () => {
        expect(resolvePeripheral(config, "TAU0").settingsKey).toBe("TAU0");
    });

    it("is case-insensitive", () => {
        expect(resolvePeripheral(config, "wdt").settingsKey).toBe("WDT");
    });

    it("returns the declaration but no node for an unconfigured peripheral", () => {
        const r = resolvePeripheral(config, "Serial");
        expect(r.declaration?.name).toBe("Serial");
        expect(r.node).toBeUndefined();
    });

    it("returns nothing for a name the device does not have", () => {
        expect(resolvePeripheral(config, "CAN")).toEqual({});
    });
});

describe("against the real RL78/G13 fixture", () => {
    const path = join("fixtures", "sample-project", "RL78_G13_Tutorial_Basic_Operation_CC.mtpj");
    const config = parseCodeGeneratorConfig(readFileSync(path, "utf-8"));

    it("finds all 12 peripherals the device declares", () => {
        expect(config.declarations).toHaveLength(12);
        expect(config.declarations.map((d) => d.name)).toEqual([
            "CGC",
            "PORT",
            "INTC",
            "Serial",
            "ADC",
            "TAU",
            "WDT",
            "RTC",
            "IT",
            "PCLBUZ",
            "DMAC",
            "LVD",
        ]);
    });

    it("matches the settings counts observed in the project file", () => {
        expect(countSettings(config.settings.CGC)).toBe(49);
        expect(countSettings(config.settings.PORT)).toBe(290);
        expect(countSettings(config.settings.TAU0)).toBe(30);
        expect(countSettings(config.settings.WDT)).toBe(6);
    });

    it("reads WDT's values verbatim", () => {
        expect(flattenSettings(config.settings.WDT)).toEqual({
            Operation: "unused",
            Overflow_time: "7",
            Window_opening_time: "2",
            Standby_operation: "enable",
            Interval_interrupt: "use",
            Interval_interrupt_priority: "3",
        });
    });
});
