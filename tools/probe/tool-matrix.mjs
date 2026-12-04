// Which debug capabilities survive without the Integration Service?
// Simulator only. Each probe is one session method, exercised for real.
import { loadConfig } from "../../dist/config/config.js";
import { getDebugSession } from "../../dist/core/debug-session.js";

const PROJECT = process.argv[2];
if (!PROJECT) {
    console.error("Usage: node <this> <project>.mtpj   (use a COPY -- fixtures are read-only)");
    process.exit(2);
}
const session = getDebugSession(loadConfig());
const rows = [];
const probe = async (tool, fn) => {
    try {
        const v = await fn();
        rows.push([tool, "OK", String(JSON.stringify(v) ?? "(void)").slice(0, 70)]);
    } catch (err) {
        const m = String(err?.message ?? err);
        rows.push([tool, /Integration Service socket/.test(m) ? "NEEDS SOCKET" : "ERROR", m.slice(0, 70)]);
    }
};

try {
    await session.start({ projectPath: PROJECT, debugTool: "Simulator" });
    await probe("csplus_debug_status", () => session.info());
    await probe("csplus_debug_control continue", async () => { await session.continueRun(); return "went"; });
    await probe("csplus_debug_control pause", () => session.suspend());
    await probe("csplus_backtrace", () => session.backtrace());
    await probe("csplus_disassemble", () => session.disassemble("0xd8", 2));
    await probe("csplus_list_sfr", async () => (await session.iorList("")).length);
    await probe("csplus_action_log list", () => session.listActionEvents());
    await probe("csplus_read_register", () => session.getRegister("pc"));
    await probe("csplus_read_memory", () => session.readMemoryBytes(0xd8, 6));
    await probe("csplus_write_memory", async () => {
        await session.writeMemory(0xffe00, 2, "a55a");
        return await session.readMemoryBytes(0xffe00, 2);
    });
    await probe("symbolToAddress", () => session.symbolToAddress("main"));
    await probe("sourceLineAddress", () => session.sourceLineAddress("r_main.c", 64));
    await probe("csplus_breakpoint add", () => session.addAddressBreakpoint(0xd8));
    await probe("csplus_breakpoint list", () => session.listBreakpoints());
    await probe("csplus_breakpoint skip", () => session.skipAllBreakpoints(true));
    await probe("csplus_breakpoint clear", () => session.removeAllBreakpoints());
    await probe("csplus_debug_control stepIn", async () => { await session.stepIn(); return "in"; });
    await probe("expression read", () => session.getExpressionInt("g_count"));
    await probe("expression info", () => session.getExpressionInfo("g_count"));
    await probe("variable type (expected gap)", () => session.getVariableType("g_count"));
    await probe("csplus_write_register", () => session.setRegister("A", 1));
    await probe("csplus_observe (reads)", async () => {
        const v = await session.getExpressionInt("g_count");
        return { g_count: v, pc: await session.getRegister("pc") };
    });
    await probe("variable size", () => session.getVariableSize("g_count"));
    await probe("csplus_timer_measure", async () => ({
        supported: await session.isTimerSupported(),
        timers: await session.listTimers(),
    }));
    await probe("csplus_debug_control step", async () => { await session.stepOver(); return "stepped"; });

    // "run" was socket-only until 2026-10-29, which the matrix never noticed
    // because it never called it. It is a reset followed by a go.
    await probe("csplus_debug_control run", async () => {
        await session.resume(false);
        const running = await session.isRunning();
        await new Promise((r) => setTimeout(r, 1500));
        await session.suspend();
        return { running, runBreak: await session.getTimeMeasurement("Run-Break") };
    });
    await probe("run + waitForBreak at main", async () => {
        await session.suspend();
        await session.addAddressBreakpoint(await session.symbolToAddress("main"));
        await session.resume(true, 10_000);
        const pc = await session.getRegister("pc");
        await session.removeAllBreakpoints();
        return { halted: !(await session.isRunning()), pc: `0x${pc.toString(16)}` };
    });

    // The MCP SDK runs tool calls concurrently; the script channel is one mailbox.
    // Before the queue, one of these would time out -- or execute and be reported
    // as unanswered.
    await probe("parallel calls (3)", async () => {
        const [pc, bytes, count] = await Promise.all([
            session.getRegister("pc"),
            session.readMemoryBytes(0xd8, 2),
            session.getExpressionInt("g_count"),
        ]);
        return { pc, bytes, count };
    });
} finally {
    await session.stop().catch((e) => rows.push(["stop", "ERROR", String(e?.message ?? e)]));
}
console.log("\n=== MATRIX ===");
for (const [tool, status, detail] of rows) console.log(`${status.padEnd(13)} ${tool.padEnd(32)} ${detail}`);
