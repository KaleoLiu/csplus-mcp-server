import { describe, expect, it } from "vitest";
import {
    assertNotSubProject,
    buildScript,
    extractPayload,
    ScriptError,
} from "../../src/core/script-runner.js";

describe("buildScript", () => {
    it("keeps generated source pure ASCII even for CJK arguments", () => {
        const src = buildScript("return 1", { path: "C:\\專案\\日本語.mtpj" });
        for (let i = 0; i < src.length; i++) {
            expect(src.charCodeAt(i)).toBeLessThanOrEqual(0x7f);
        }
    });

    it("round-trips arguments through the Python literal escaping", () => {
        // Mirrors what IronPython does: read the single-quoted literal, then json.loads.
        const args = {
            path: "C:\\專案\\a b\\x.mtpj",
            quote: 'it\'s "quoted"',
            newline: "a\nb",
            backslash: "\\\\server\\share",
        };
        const src = buildScript("return ARGS", args);
        const literal = /^ARGS = json\.loads\('(.*)'\)$/m.exec(src)?.[1];
        expect(literal).toBeDefined();

        // Undo the Python single-quoted-literal escaping.
        const pythonString = (literal as string).replace(/\\(.)/g, (_m, c) =>
            c === "\\" ? "\\" : c === "'" ? "'" : `\\${c}`,
        );
        expect(JSON.parse(pythonString)).toEqual(args);
    });

    it("indents the body into __main and leaves blank lines empty", () => {
        const src = buildScript("x = 1\n\nreturn x", {});
        expect(src).toContain("def __main(ARGS):\n    x = 1\n\n    return x");
    });
});

describe("extractPayload", () => {
    const wrap = (json: string) =>
        `noise before\n<<<CSPLUS_JSON_BEGIN>>>\n${json}\n<<<CSPLUS_JSON_END>>>\nnoise after`;

    it("extracts a success payload", () => {
        expect(extractPayload(wrap('{"ok":true,"data":{"a":1}}'))).toEqual({
            ok: true,
            data: { a: 1 },
        });
    });

    it("survives the >>> prefix CS+ writes before console output", () => {
        const out = `>>><<<CSPLUS_JSON_BEGIN>>>\n{"ok":true,"data":42}\n<<<CSPLUS_JSON_END>>>`;
        expect(extractPayload(out)).toEqual({ ok: true, data: 42 });
    });

    it("throws with the console tail when no markers are present", () => {
        expect(() => extractPayload("SyntaxError: invalid syntax")).toThrow(ScriptError);
        expect(() => extractPayload("SyntaxError: invalid syntax")).toThrow(/console tail/);
    });

    it("throws when the payload is not valid JSON", () => {
        expect(() => extractPayload(wrap("{not json"))).toThrow(/not valid JSON/);
    });
});

describe("assertNotSubProject", () => {
    it("accepts a main project", () => {
        expect(() => assertNotSubProject("C:projmain.mtpj")).not.toThrow();
    });

    it("rejects a subproject and says where to point instead", () => {
        // CS+ answers "(E0218006) Specify valid project file." before any script
        // runs, so without this the caller sees a generic no-payload error with
        // the real reason buried in a console tail.
        expect(() => assertNotSubProject("C:projchild.mtsp")).toThrow(/subproject/i);
        expect(() => assertNotSubProject("C:projchild.mtsp")).toThrow(/\.mtpj/);
    });

    it("does not care about case", () => {
        expect(() => assertNotSubProject("C:projCHILD.MTSP")).toThrow(ScriptError);
    });
});
