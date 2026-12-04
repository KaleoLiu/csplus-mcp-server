// Tier-1 check: can a debug session live on the script channel alone?
// Simulator only -- this must never touch the E2 Lite.
import { loadConfig } from "../../dist/config/config.js";
import { getDaemon } from "../../dist/core/daemon.js";
import { getDebugSession } from "../../dist/core/debug-session.js";

const PROJECT = process.argv[2];
if (!PROJECT) {
    console.error("Usage: node <this> <project>.mtpj   (use a COPY -- fixtures are read-only)");
    process.exit(2);
}

const log = (...a) => console.log("[harness]", ...a);
const config = loadConfig();
const session = getDebugSession(config);
const daemon = getDaemon(config);

try {
    log("starting session on the Simulator ...");
    const info = await session.start({ projectPath: PROJECT, debugTool: "Simulator" });
    log("session:", JSON.stringify(info));
    log("daemon status:", JSON.stringify(daemon.status()));

    log("isRunning ->", await session.isRunning());

    const where = await daemon.runScriptCommand("where");
    log("backtrace frames:", JSON.stringify(where.data));

    const sfr = await daemon.runScriptCommand("getIorList", { category: "" });
    log("SFR count:", Array.isArray(sfr.data) ? sfr.data.length : sfr.data);

    const dis = await daemon.runScriptCommand("disassemble", { address: 0, count: 3 });
    log("disassembly:", JSON.stringify(dis.data));

    log("go ...");
    await daemon.runScriptCommand("go");
    await new Promise((r) => setTimeout(r, 1500));
    log("isRunning while going ->", await session.isRunning());

    log("suspend ...");
    log("suspend outcome:", JSON.stringify(await session.suspend()));
    log("isRunning after suspend ->", await session.isRunning());
    const where2 = await daemon.runScriptCommand("where");
    log("backtrace after suspend:", JSON.stringify(where2.data));

    // A socket-only operation must fail with the explanation, not hang.
    try {
        await session.readMemory(0xf0000, 4);
        log("readMemory UNEXPECTEDLY succeeded");
    } catch (err) {
        log("readMemory refused as expected:", (err?.message ?? String(err)).slice(0, 220));
    }
} catch (err) {
    log("FAILED:", err?.message ?? err);
    process.exitCode = 1;
} finally {
    log("stopping ...");
    try {
        log("stop outcome:", JSON.stringify(await session.stop()));
    } catch (err) {
        log("stop FAILED:", err?.message ?? err);
        process.exitCode = 1;
    }
}
