import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../src/utils/logger.js";

/**
 * JSON.stringify(new Error("x")) is "{}". Passing an Error to the logger used to
 * keep the message and throw away the reason -- which is how a tool that failed
 * to load vanished from the server with nothing in the log to say why.
 */
describe("logger", () => {
    afterEach(() => vi.restoreAllMocks());

    function capture(): string[] {
        const lines: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
            lines.push(String(chunk));
            return true;
        });
        return lines;
    }

    it("keeps an Error's message when it is passed directly", () => {
        const lines = capture();

        logger.error("Fatal error", new Error("the actual reason"));

        expect(lines.join("")).toMatch(/the actual reason/);
    });

    it("keeps an Error's message when it is nested in the data", () => {
        const lines = capture();

        logger.warn("CS+ daemon did not stop cleanly", { err: new Error("nested reason") });

        expect(lines.join("")).toMatch(/nested reason/);
        expect(lines.join("")).not.toMatch(/"err":\{\}/);
    });

    it("leaves ordinary data alone", () => {
        const lines = capture();

        logger.info("plain", { a: 1, b: "two" });

        expect(JSON.parse(lines[0]).data).toEqual({ a: 1, b: "two" });
    });
});
