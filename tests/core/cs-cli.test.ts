import { describe, expect, it } from "vitest";
import type { CsPlusConfig } from "../../src/config/types.js";
import { CsCli, describeAbnormalExit } from "../../src/core/cs-cli.js";

// buildArgs never touches the config; the exe is only resolved in run().
const cli = new CsCli({} as CsPlusConfig);

const PROJ = "C:\\p\\Proj.mtpj";

describe("buildArgs", () => {
    it("puts the project file last, as CS+ requires", () => {
        const args = cli.buildArgs({ projectPath: PROJ, action: "build" });
        expect(args[args.length - 1]).toBe(PROJ);
    });

    it("maps each action to its flag", () => {
        const flag = (action: Parameters<typeof cli.buildArgs>[0]["action"]) =>
            cli.buildArgs({ projectPath: PROJ, action })[0];
        expect(flag("build")).toBe("/bb");
        expect(flag("rebuild")).toBe("/br");
        expect(flag("clean")).toBe("/bc");
        expect(flag("clean-build")).toBe("/bcb");
        expect(flag("build-option-list")).toBe("/bol");
    });

    it("forces en-US so the parser's English markers keep matching", () => {
        // On a Japanese CS+ the summary reads "終了(エラー:0個, 警告:3個)", which no
        // pattern here matches -- a successful build would be reported as failed.
        const args = cli.buildArgs({ projectPath: PROJ, action: "build" });
        expect(args).toContain("/lang");
        expect(args[args.indexOf("/lang") + 1]).toBe("en-US");
    });

    it("lets a caller override the display language", () => {
        const args = cli.buildArgs({
            projectPath: PROJ,
            action: "build",
            displayLanguage: "ja-JP",
        });
        expect(args[args.indexOf("/lang") + 1]).toBe("ja-JP");
    });

    it("passes the build mode straight after the action flag", () => {
        expect(
            cli.buildArgs({ projectPath: PROJ, action: "rebuild", buildMode: "Release" }),
        ).toEqual(["/br", "Release", "/lang", "en-US", PROJ]);
    });

    it("omits the build mode for /bol, which takes no operand", () => {
        const args = cli.buildArgs({
            projectPath: PROJ,
            action: "build-option-list",
            buildMode: "Release",
        });
        expect(args).not.toContain("Release");
    });

    it("joins disabled plug-ins with commas", () => {
        const args = cli.buildArgs({
            projectPath: PROJ,
            action: "build",
            disablePlugins: ["InCarTools", "CodePart2"],
        });
        expect(args[args.indexOf("/np") + 1]).toBe("InCarTools,CodePart2");
    });
});

describe("describeAbnormalExit", () => {
    it("says nothing about a clean exit", () => {
        expect(describeAbnormalExit(0)).toBeNull();
        expect(describeAbnormalExit(null)).toBeNull();
    });

    it("names the access violation CS+ faults with on a rejected command line", () => {
        // Observed through a Node pipe; redirecting to a file reports 0 instead.
        const msg = describeAbnormalExit(3221225477);
        expect(msg).toContain("0xC0000005");
        expect(msg).toContain("access violation");
    });

    it("makes clear the output before the fault is still complete", () => {
        expect(describeAbnormalExit(3221225477)).toContain("complete");
    });

    it("still reports an exit code it has no name for", () => {
        expect(describeAbnormalExit(42)).toContain("0x2A");
    });
});
