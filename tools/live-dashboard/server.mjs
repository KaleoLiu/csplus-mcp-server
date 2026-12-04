/**
 * Live variable dashboard for an open debug session.
 *
 * Holds one CS+ debug session and polls a set of expressions on a timer, serving
 * the result to a page on localhost. It exists because a browser has no path to
 * an emulator -- something on this machine has to hold the session.
 *
 * NOTHING HERE KNOWS ABOUT ANY PARTICULAR FIRMWARE. The project path, the
 * expressions, and the tables that turn a raw number into a name all come from a
 * watch file supplied at run time:
 *
 *     npm run dashboard -- <path-to-watch.json>
 *     node tools/live-dashboard/server.mjs <path-to-watch.json>
 *
 * Keep that file with the firmware it describes, not in this repository.
 * See watch.example.json for the shape.
 *
 * WHY POLLING IS VIABLE AT ALL (measured 2026-08-12)
 *
 *   Reads during execution on an E1/E2 Lite are refused by default, and that
 *   looks like a hardware limit. It is one project setting:
 *
 *       DebuggerProperty-OptionalProperty-AccessMemory-PermitToStopAndRead
 *
 *   With it "No", polling means halt-read-continue at ~700ms a sample, so 1 Hz
 *   leaves the target stopped ~70% of the time and the instrument visibly
 *   misbehaves. With it "Yes", 16 expressions cost ~190ms with no halt at all.
 *   That is the difference between this being a toy and being usable, so the
 *   server probes once at startup and says which path it got -- see probeReadPath.
 *
 * SHUTDOWN IS A SAFETY MATTER, NOT HOUSEKEEPING
 *
 *   A session that is not stopped cleanly leaves CS+ holding the emulator, and an
 *   E2 Lite in that state needs a physical USB replug -- there is no software
 *   recovery. Every exit path goes through shutdown(), including SIGINT.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../dist/config/config.js";
import {
    allRead,
    applyLinear,
    checkWrite,
    decode,
    readPathIsRunning,
    route,
    settingsDue,
    watchEntries,
    writableEntries,
    writeRefusedWhileRunning,
} from "./decode.mjs";
import { pollOnce, readInto as readEntriesInto } from "./poll.mjs";
import { getDebugSession } from "../../dist/core/debug-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------- watch file */

const watchPath = process.argv[2] ?? process.env.WATCH_FILE;
if (!watchPath) {
    process.stderr.write(
        "Usage: node tools/live-dashboard/server.mjs <watch.json>\n\n" +
            "The watch file names the project, the expressions to poll and how to decode\n" +
            "them. It belongs with the firmware it describes. See watch.example.json.\n",
    );
    process.exit(2);
}

/** @type {{title?:string, projectPath:string, periodMs?:number, port?:number,
 *          history?:number, enums?:Record<string,Record<string,string>>,
 *          meters?:Array<{label:string,expr:string}>,
 *          charts?:Array<{expr:string,name:string}>,
 *          live?:Array<object>, static?:Array<object>}} */
let watch;
try {
    watch = JSON.parse(await readFile(resolve(watchPath), "utf8"));
} catch (err) {
    process.stderr.write(`Could not read the watch file: ${err}\n`);
    process.exit(2);
}
for (const required of ["projectPath"]) {
    if (!watch[required]) {
        process.stderr.write(`Watch file is missing "${required}".\n`);
        process.exit(2);
    }
}

const PORT = Number(process.env.PORT ?? watch.port ?? 7847);
const PERIOD_MS = Number(process.env.PERIOD_MS ?? watch.periodMs ?? 1000);
const HISTORY = Number(watch.history ?? 180);

/**
 * How often `settings` is re-read, in ticks. 0 disables it.
 *
 * Three tiers, because a target has three genuinely different kinds of value and
 * collapsing them was a real bug:
 *
 *   live      changes on its own, every tick
 *   settings  changes when the operator edits it -- must be re-read, or the page
 *             shows the startup value forever with nothing to say it is stale
 *   static    fixed once calibration is done, so read once and left alone
 *
 * The first version had only `live` and `static`, with setpoints in `static`.
 * Changing a setpoint on the panel then did nothing visible, and there was no
 * way to tell that from the firmware ignoring the edit.
 */
const SETTINGS_EVERY = Number(watch.settingsEveryTicks ?? 5);
/* Entries without an `expr` are comments -- JSON has no other way to carry one
   inside an array, and a watch file benefits from explaining itself. */
const LIVE = watchEntries(watch.live);
const SETTINGS = watchEntries(watch.settings);
const STATIC = watchEntries(watch.static);
const ENUMS = watch.enums ?? {};
/* Empty unless the watch file says otherwise, so a dashboard that was read-only
   yesterday stays read-only after this upgrade without anyone deciding to. */
const WRITABLE = writableEntries(watch.writable);

/* ------------------------------------------------------------------ state */

const state = {
    title: watch.title ?? "Live",
    connected: false,
    project: watch.projectPath,
    periodMs: PERIOD_MS,
    startedAt: new Date().toISOString(),
    tick: 0,
    settingsEveryTicks: SETTINGS_EVERY,
    settingsReadAtTick: 0,
    staticReadAtTick: 0,
    lastPollMs: null,
    targetRunning: null,
    readPath: null,
    warning: null,
    error: null,
    meters: watch.meters ?? [],
    charts: watch.charts ?? [],
    /* The page needs the permitted set to render controls, and a reader needs it
       to know the dashboard can write at all. Empty list = read-only, visibly. */
    writable: WRITABLE,
    lastWrite: null,
    live: {},
    static: {},
    history: {},
};

for (const item of LIVE) if (item.chart) state.history[item.expr] = [];

const push = (expr, value) => {
    const h = state.history[expr];
    if (!h) return;
    h.push(value);
    if (h.length > HISTORY) h.shift();
};

/* ------------------------------------------------------------- the session */

const config = loadConfig();
const session = getDebugSession(config);
let stopping = false;
let timer = null;

const readOne = (entry) =>
    entry.float ? session.getExpressionFloat(entry.expr) : session.getExpressionInt(entry.expr);

/**
 * One thing on the socket at a time.
 *
 * The poll loop and an HTTP request are separate entry points into the *same*
 * 61246 connection, and that protocol has **no request id** -- replies are
 * matched purely by send order. A write arriving between a poll's own reads
 * therefore does not merely interleave: from then on every reply is handed to
 * the wrong caller, so each value is plausible and each one means something
 * else, with nothing reporting it (CLAUDE.md 1.6).
 *
 * `setTimeout` chaining is not enough on its own -- a request handler runs
 * during any `await` inside poll(). So every use of `session` goes through here.
 * Failures do not poison the chain: the gate advances on rejection too, or one
 * failed write would stop all polling.
 */
let gate = Promise.resolve();
function exclusive(fn) {
    const result = gate.then(() => fn());
    /* The queue's own promise must never reject, or the next caller inherits
       this one's failure and the chain stops moving. The caller still sees the
       real outcome through `result`. */
    gate = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
}

/**
 * Decide once whether reads during execution actually work here.
 *
 * Polling without checking would "work" either way -- it would just silently be
 * a halt-read-continue loop hammering the target, which is exactly what this is
 * meant to avoid. So run the target, try one read, and report which path it got.
 */
async function probeReadPath() {
    if (!LIVE.length) {
        state.readPath = "nothing to poll";
        return;
    }
    if (!(await session.isRunning())) await session.continueRun();
    try {
        await readOne(LIVE[0]);
        /**
         * A read succeeding is not the same as a read *during execution*: a
         * halted target answers every read, so calling this "running" without
         * checking would report the property this whole probe exists to
         * establish, on evidence that cannot distinguish it.
         *
         * Measured on the Simulator 2026-08-17: the read came back, the label
         * said "running", and the target was halted the entire time --
         * `g_dash_tick` never moved and `targetRunning` was false from the first
         * poll onward.
         */
        state.readPath = (await session.isRunning().catch(() => null)) ? "running" : "read while halted";
        if (state.readPath !== "running") {
            state.warning =
                "The read succeeded, but the target is not executing -- so nothing here has " +
                "shown that reads during execution work. Values will not change until the " +
                "target runs.";
        }
    } catch (err) {
        const text = String(err);
        if (text.includes("E1212294")) {
            state.readPath = "refused";
            state.warning =
                "Reads during execution are refused, so nothing can be polled without stopping " +
                "the target. Set AccessMemory-PermitToStopAndRead to Yes in the project " +
                "(CS+ property panel: Access memory while running > Access by stopping execution).";
        } else if (text.includes("E1203129")) {
            /* The RAM monitor itself refusing, which is not the same as not being
               allowed to read: it is transient, and measured here immediately
               after a session opens. The poll loop clears this as soon as a read
               comes back, so it is a note rather than a verdict. */
            state.readPath = "settling";
            state.warning =
                "Real-time RAM monitoring was not ready on the first read (E1203129). " +
                "This clears itself once reads start coming back; it also happens for real " +
                "if the CPU enters HALT/STOP, which cannot be monitored.";
        } else {
            state.readPath = "error";
            state.warning = `Probe read failed: ${text}`;
        }
    }
}

/** The session-backed side of a read; everything else lives in poll.mjs. */
const deps = () => ({
    read: readOne,
    enums: ENUMS,
    onChartValue: push,
    now: () => Date.now(),
    isRunning: () => session.isRunning().catch(() => null),
});

const readInto = (bucket, entries) =>
    exclusive(() => readEntriesInto(bucket, entries, deps()));

async function poll() {
    await exclusive(() => pollOnce(state, { live: LIVE, settings: SETTINGS, statics: STATIC }, deps()));
}

/**
 * Write one permitted value, then read it back.
 *
 * Read-back is not decoration. `csplus_set_peripheral_config` exists because
 * this toolchain accepts values it does not apply, and the same is true one
 * layer down: a write that "succeeded" and a write that landed are different
 * claims. What the page shows is the read-back, never the requested value.
 *
 * @param {{expr: string, type?: string}} entry
 * @param {number} value
 */
async function writeOne(entry, value) {
    return exclusive(async () => {
        const float = entry.type === "float";
        if (float) await session.setExpressionFloat(entry.expr, value);
        else await session.setExpressionInt(entry.expr, value);
        const readBack = float
            ? await session.getExpressionFloat(entry.expr)
            : await session.getExpressionInt(entry.expr);
        return readBack;
    });
}

async function loop() {
    if (stopping) return;
    try {
        await poll();
        state.error = null;
    } catch (err) {
        state.error = String(err);
    }
    if (!stopping) timer = setTimeout(loop, PERIOD_MS);
}

/* ------------------------------------------------------------------ server */

const httpServer = createServer(async (req, res) => {
    try {
        /**
         * The only reliable way to stop this from outside.
         *
         * Ctrl-C reaches it when it owns a console, but a process started from a
         * background shell has no console to signal, and killing it instead skips
         * shutdown() -- which is how you end up force-killing CS+ and finding out
         * afterwards whether the emulator survived. Measured 2026-08-12: a
         * CTRL_C_EVENT delivered via AttachConsole did not reach it, and the
         * socket-first cleanup could not shut its daemon down either.
         *
         * Safe to expose without authentication because the server binds
         * 127.0.0.1 only, and the worst it does is what Ctrl-C would have done.
         */
        const target = route(req.url);

        if (target === "shutdown") {
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
            res.end("closing the debug session cleanly\n");
            setImmediate(() => void shutdown("shutdown requested over HTTP"));
            return;
        }
        /* Calibration is read once, on the stated understanding that it is fixed
           once set. Recalibrating is the exception, and it would otherwise need a
           restart to show up -- so it can be asked for instead. */
        if (target === "refresh") {
            await readInto(state.static, STATIC);
            await readInto(state.static, SETTINGS);
            state.settingsReadAtTick = state.tick;
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
            res.end(`re-read ${STATIC.length} calibration and ${SETTINGS.length} setting values\n`);
            return;
        }
        if (target === "set") {
            /**
             * POST, deliberately, where /api/shutdown is a GET.
             *
             * That route's comment argues a GET is fine because the worst it does
             * is what Ctrl-C would have done. Writing to a running target is not
             * in that class: a GET with side effects fires on a browser prefetch,
             * a reload, a back-button, or any other page open on this machine.
             * The bind is 127.0.0.1, which limits who can reach it -- not what an
             * accident can do.
             */
            if (req.method !== "POST") {
                res.writeHead(405, {
                    "content-type": "text/plain; charset=utf-8",
                    allow: "POST",
                });
                res.end(`use POST: curl -X POST localhost:${PORT}/api/set -d '{"expr":"...","value":0}'\n`);
                return;
            }

            /* Bounded because the body is read into memory before anything looks
               at it, and this process is holding a debug session. */
            let body = "";
            let tooLarge = false;
            for await (const chunk of req) {
                body += chunk;
                if (body.length > 4096) {
                    tooLarge = true;
                    break;
                }
            }
            if (tooLarge) {
                /* Breaking out of the for-await leaves the request paused, and
                   this process stays up for hours holding a debug session. */
                req.destroy();
                res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ ok: false, error: "body too large" }));
                return;
            }

            let parsed;
            try {
                parsed = JSON.parse(body || "{}");
            } catch {
                res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ ok: false, error: 'body must be JSON: {"expr": "...", "value": 0}' }));
                return;
            }

            const check = checkWrite(WRITABLE, parsed.expr, parsed.value);
            if (!check.ok) {
                res.writeHead(check.status, { "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ ok: false, error: check.error }));
                return;
            }

            try {
                const readBack = await writeOne(check.entry, check.value);
                /* Report the read-back, not what was asked for. The two differ
                   exactly when something went wrong quietly, which is the case
                   worth seeing. */
                const landed = readBack === check.value;
                state.lastWrite = {
                    expr: check.entry.expr,
                    requested: check.value,
                    readBack,
                    landed,
                    at: new Date().toISOString(),
                };
                res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ ok: true, ...state.lastWrite }));
            } catch (err) {
                /* A refusal during execution is the emulator defending the one
                   property this dashboard exists for. Report it; never halt the
                   target to get the write through. */
                const running = writeRefusedWhileRunning(err);
                state.lastWrite = {
                    expr: check.entry.expr,
                    requested: check.value,
                    readBack: null,
                    landed: false,
                    error: String(err),
                    at: new Date().toISOString(),
                };
                res.writeHead(running ? 409 : 500, {
                    "content-type": "application/json; charset=utf-8",
                });
                res.end(
                    JSON.stringify({
                        ok: false,
                        expr: check.entry.expr,
                        error: String(err),
                        ...(running
                            ? {
                                  hint:
                                      "The target refused the write while running. The dashboard will not " +
                                      "stop it to force the write through -- halt it yourself if that is " +
                                      "what you want, and know that resuming is a reset (CLAUDE.md 0).",
                              }
                            : {}),
                    }),
                );
            }
            return;
        }
        if (target === "state") {
            res.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
            });
            res.end(JSON.stringify(state));
            return;
        }
        if (target === "page") {
            const html = await readFile(join(HERE, "page.html"), "utf8");
            res.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
            });
            res.end(html);
            return;
        }
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
    } catch (err) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(String(err));
    }
});

/* ---------------------------------------------------------------- lifecycle */

async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    process.stderr.write(`\n${signal} -- closing the debug session cleanly...\n`);
    httpServer.close();
    try {
        const outcome = await session.stop();
        process.stderr.write(
            outcome?.debugToolDisconnected === false
                ? "WARNING: the debug tool did not disconnect. Check csplus_flash_info; " +
                      "E3000204 means the USB needs replugging.\n"
                : "Session closed.\n",
        );
    } catch (err) {
        process.stderr.write(
            `Failed to stop the session: ${err}\nReplug the emulator before reusing it.\n`,
        );
    }
    process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => void shutdown(signal));
}

/**
 * Bounded runs, for smoke tests. Killing this process from outside is the one
 * thing that must not happen -- a hard kill skips shutdown(), leaves CS+ holding
 * the emulator, and an E2 Lite in that state needs a physical replug. So a test
 * asks it to stop itself instead.
 */
if (process.env.EXIT_AFTER_MS) {
    const ms = Number(process.env.EXIT_AFTER_MS);
    setTimeout(() => void shutdown(`EXIT_AFTER_MS (${ms}ms)`), ms).unref();
}

async function main() {
    process.stderr.write(`Opening ${watch.projectPath} ...\n`);
    /**
     * `debugTool` is optional, and leaving it out keeps the old behaviour: the
     * project's own configured tool is used, whatever that is.
     *
     * Worth being able to state explicitly, because the default is silent. A
     * watch file names a project, not a target, so a dashboard pointed at a
     * project last used on hardware connects to that hardware -- and on an E2
     * Lite the cost of finding that out by accident is a physical replug. Saying
     * "Simulator" here is also what makes this server testable without a board.
     */
    await session.start({
        projectPath: watch.projectPath,
        ...(watch.debugTool ? { debugTool: watch.debugTool } : {}),
    });
    state.connected = true;

    /* Breakpoints and action events survive across sessions and are separate
       lists; a leftover event on a hot address is enough to make firmware look
       broken. Clear both before polling anything. */
    await session.removeAllBreakpoints();
    await session.clearActionEvents();

    await probeReadPath();
    await readInto(state.static, STATIC);
    await readInto(state.static, SETTINGS);

    httpServer.listen(PORT, "127.0.0.1", () => {
        process.stderr.write(`\n  ${state.title}   http://127.0.0.1:${PORT}\n`);
        process.stderr.write(
            `  debug tool: ${watch.debugTool ?? "(the project's own setting)"}\n` +
                `  read path: ${state.readPath}   period: ${PERIOD_MS} ms\n`,
        );
        /* Say plainly whether this dashboard can write, because "read-only" is
           what it has always been and the difference is not visible on the page. */
        process.stderr.write(
            WRITABLE.length
                ? `  writable: ${WRITABLE.map((w) => w.expr).join(", ")}  (POST /api/set)\n`
                : "  writable: nothing -- read-only, no \"writable\" list in the watch file\n",
        );
        if (state.warning) process.stderr.write(`  WARNING: ${state.warning}\n`);
        process.stderr.write(
            `  Stop it with Ctrl-C, or from anywhere:  curl http://127.0.0.1:${PORT}/api/shutdown\n` +
                "  Do NOT kill this process -- that skips the clean session close.\n\n",
        );
    });

    void loop();
}

main().catch(async (err) => {
    process.stderr.write(`Startup failed: ${err}\n`);
    await shutdown("startup failure");
});
