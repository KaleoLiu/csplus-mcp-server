// Does a second debug_start reuse the running CS+, or tear it down and relaunch?
// Simulator only. Before the fix the pid changed on every call.
import { loadConfig } from "../../dist/config/config.js";
import { getDaemon } from "../../dist/core/daemon.js";
import { getDebugSession } from "../../dist/core/debug-session.js";

const PROJECT = process.argv[2];
if (!PROJECT) {
    console.error("Usage: node tools/probe/daemon-reuse.mjs <project>.mtpj   (use a COPY)");
    process.exit(2);
}
const config = loadConfig();
const session = getDebugSession(config);
const daemon = getDaemon(config);
const log = (...a) => console.log("[reuse]", ...a);

try {
    const t1 = Date.now();
    await session.start({ projectPath: PROJECT, debugTool: "Simulator" });
    const pid1 = daemon.status().pid;
    log(`start #1  pid=${pid1}  ${Date.now() - t1}ms  channels=${daemon.status().channels}`);

    const t2 = Date.now();
    await session.start({ projectPath: PROJECT, debugTool: "Simulator" });
    const pid2 = daemon.status().pid;
    log(`start #2  pid=${pid2}  ${Date.now() - t2}ms`);

    log(pid1 === pid2 ? "REUSED -- same CS+, no relaunch" : "RELAUNCHED -- the bug is still there");
} finally {
    log("stop:", JSON.stringify(await session.stop()));
}
