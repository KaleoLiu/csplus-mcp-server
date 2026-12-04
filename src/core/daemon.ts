import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CsPlusConfig } from "../config/types.js";
import { logger } from "../utils/logger.js";
import { resolveCsPlusCliExe } from "../utils/path-resolver.js";
import { DEFAULT_IS_PORT, IsClient } from "./is-client.js";
import { toPythonJsonLiteral } from "./script-runner.js";

/**
 * A long-lived CS+ process that keeps a debug session alive.
 *
 * One-shot `/ps` scripts cannot debug: CubeSuite+.exe exits the moment the script
 * returns, taking the debug session with it. So the daemon script opens the
 * external-communications socket and then blocks forever; everything afterwards
 * goes over that socket, which costs milliseconds instead of the 5-8 seconds a
 * fresh CS+ launch does.
 *
 * A second, much narrower channel runs alongside it: a request/reply file pair the
 * daemon script polls. It exists for the few things the socket has no command for
 * at all -- continuing execution being the one that matters (see `daemonScript`).
 */

/** How often the daemon script looks for a new request. */
const SCRIPT_COMMAND_POLL_MS = 100;
/** How often this side re-reads the reply file while waiting. */
const SCRIPT_REPLY_POLL_MS = 50;
/** Default round-trip deadline for a script command. */
const SCRIPT_COMMAND_TIMEOUT_MS = 15_000;
/**
 * How long to look for the socket once the script channel is already answering.
 *
 * Short on purpose. `server.Start()` runs before the command loop, so by the time
 * a ping comes back the socket is either open or never coming -- there is nothing
 * to wait out, and waiting is what a missing Integration Service used to cost.
 */
const SOCKET_OPTIONAL_TIMEOUT_MS = 5_000;

/**
 * Selects the debug tool, publishes what it picked, opens the socket, then serves
 * script commands until killed.
 *
 * It deliberately does NOT call `debugger.Connect()`: LaunchDebugSession over the
 * socket connects by itself, and connecting here first makes it fail with
 * "Already connected (C0602000)". Switching the tool must still happen here,
 * because the socket protocol has no command for it.
 *
 * The outcome goes to a file because once the script blocks there is no other way
 * to report it.
 *
 * **The command loop is what makes a real continue possible.** The 27-command
 * socket has no continue -- its only run is `ResumeDebugSession`, which restarts
 * from reset. The Python API does have one (`debugger.Go`, documented as "this
 * function continues program execution"), and `debugger` is in scope right here,
 * in the process holding the session. Parking the script in `sleep(3600)` was the
 * only reason that was out of reach. So instead of sleeping it polls a request
 * file, runs the command, and writes a reply -- a side channel alongside the
 * socket, for the handful of things the socket cannot express.
 *
 * Every read is wrapped: a half-written request file (the writer renames into
 * place, but a torn read is still cheap to guard against) just fails to parse and
 * is retried on the next tick. The loop must never die -- if it does, the session
 * stays up but silently stops accepting commands.
 */
function daemonScript(args: {
    statusPath: string;
    cmdPath: string;
    respPath: string;
    debugTool: string | null;
}): string {
    return `# CS+ MCP daemon -- keeps CS+ alive so a debug session can persist.
import time
import json
import os

ARGS = json.loads('${toPythonJsonLiteral(args)}')
status = {"requestedTool": ARGS["debugTool"], "toolBefore": None, "toolAfter": None,
          "error": None, "integrationService": None}

try:
    status["toolBefore"] = str(debugger.DebugTool.GetType())
except Exception, e:
    status["error"] = "GetType failed: %s" % e

if ARGS["debugTool"]:
    try:
        debugger.DebugTool.Change(getattr(DebugTool, ARGS["debugTool"]))
    except Exception, e:
        status["error"] = "DebugTool.Change failed: %s" % e

try:
    status["toolAfter"] = str(debugger.DebugTool.GetType())
except Exception, e:
    pass

# The Integration Service is an OPTIONAL CS+ component, and "server" simply does
# not exist when it is not installed (measured 2026-09-22 on CS+ V9.08.00.00 --
# the CHM documents the facility, the folder
# Plugins\\PythonConsole\\integration_service is absent). This line used to be
# unguarded, so the NameError killed the whole daemon before the command loop
# below ever started: no socket AND no file channel, which made a missing
# optional component look like a totally broken CS+.
#
# The loop underneath needs nothing but "debugger", so it runs either way. What
# is lost without the socket is the fast path, not the session.
try:
    server.Start()
    status["integrationService"] = "started"
except Exception, e:
    status["integrationService"] = "unavailable: %s" % e

f = open(ARGS["statusPath"], "w")
f.write(json.dumps(status))
f.close()

CMD_PATH = ARGS["cmdPath"]
RESP_PATH = ARGS["respPath"]
last_seq = 0
# A list rather than a bare name: IronPython 2.7 would otherwise need a global
# statement in run_command, and forgetting it fails at run time, where nothing
# type-checks this (CLAUDE.md 1.3).
RUNNING = [True]

def _int(value):
    # int() on a .NET value can fail outright -- IronPython reported "Multiple
    # targets could match" for the number ActionEvent.Set returns while the target
    # is running. Never let that kill an op: report None and keep the rest.
    try:
        return int(value)
    except Exception:
        return None

# csplus_observe switches to halting only when a read was refused BECAUSE the
# target is running. On the socket that cause is spelled out -- E1212294 "User
# program is running" -- but what the Python API puts in its exception has not
# been measured, so observe could miss the cause and return a column of nulls.
# This names the cause in words observe looks for, and only when it is the
# likely one: the target is running AND the name resolves. A name that does not
# resolve is a typo, and a typo must never start halting a running machine.
RUNNING_REFUSAL = "READ REFUSED WHILE RUNNING"

def _classify_read_failure(expr, detail):
    # A cause CS+ already named is passed through untouched -- those are measured.
    for code in ("E1212294", "E1203129", "E1245061"):
        if code in detail:
            return detail
    running = False
    try:
        running = bool(debugger.IsRunning())
    except Exception:
        pass
    if not running:
        return detail
    try:
        debugger.Address(expr)
    except Exception:
        return detail
    return "%s (the target is running and '%s' resolves; CS+ gave: %s)" % (
        RUNNING_REFUSAL, expr, detail)

def run_command(req):
    # Returns whatever the op produces, JSON-serialisable, or None. .NET objects
    # cannot be serialised, so every one is unpacked into plain dicts here.
    op = req.get("op")
    if op == "quit":
        # Ends the loop so the script returns and CS+ shuts itself down the way it
        # does after any /ps run. Without the Integration Service there is no
        # Terminatecsplus, and the alternative is child.kill() -- which is the one
        # move that leaves an emulator claimed until someone replugs it.
        RUNNING[0] = False
        return {"quitting": True}
    if op == "ping":
        # Readiness signal. The status file only proves the script reached its
        # header; this proves the command loop itself is serving, which is the
        # thing that has to be true before the socket can be declared optional.
        return {"alive": True}
    if op == "connect":
        # debugger.Connect reports failure by returning False, like most of this
        # API. Raising here is what turns that into a visible error instead of a
        # session that is reported as open and answers nothing.
        if not debugger.Connect():
            raise Exception(
                "debugger.Connect() returned False -- CS+ could not connect to the "
                "debug tool. Check that the emulator is attached and that no other "
                "CS+ is holding it.")
        return {"connected": bool(debugger.IsConnected())}
    if op == "disconnect":
        # Best-effort by design: the caller is usually shutting down, and a
        # raised exception here would lose the rest of the teardown. But the
        # result is reported, because failing to disconnect is exactly what
        # leaves an E2 Lite claimed until it is physically replugged.
        ok = False
        try:
            ok = bool(debugger.Disconnect())
        except Exception, e:
            return {"disconnected": False, "error": "%s" % e}
        return {"disconnected": ok}
    if op == "reset":
        # The socket had ResetDebugSession; without it there is no way to get the
        # CPU back to the reset vector, and "go" from wherever a download left the
        # PC is not the same thing as running the program.
        debugger.Reset()
        return
    if op == "stop":
        # The halt that pairs with "go". What it does to an already-halted target
        # is NOT measured -- suspend() therefore re-reads the run state after a
        # failure instead of assuming this is a harmless no-op.
        debugger.Stop()
        return
    if op == "isConnected":
        return {"connected": bool(debugger.IsConnected())}
    if op == "isRunning":
        return {"running": bool(debugger.IsRunning())}
    if op == "download":
        # Empty fileName means the project's own load module, which is what the
        # socket's DownloadLoadmodule did with no file argument.
        name = req.get("file") or ""
        append = bool(req.get("append", False))
        flash_erase = bool(req.get("flashErase", False))
        # LoadModule takes a load module (.abs) only: handed a .mot it returns
        # False. Hex images go through Download.Hex,
        # which carries no symbols -- the session can run it but not name anything.
        is_hex = name.lower().endswith((".mot", ".hex", ".s", ".s19", ".s28", ".s37", ".srec"))
        # Reports failure by returning False, like Connect. An unchecked False here
        # is the worst kind: the session looks open, and every later read is of
        # whatever was on the target before.
        if is_hex:
            ok = debugger.Download.Hex(name, 0, append, flash_erase)
            api = "Hex"
        else:
            ok = debugger.Download.LoadModule(name, DownloadOption.Both, append, flash_erase)
            api = "LoadModule"
        if ok is False:
            raise Exception(
                "debugger.Download.%s returned False for '%s' -- nothing was "
                "downloaded. The project may not have been built." % (api, name or "(project load module)"))
        return {"file": name, "api": api, "raw": str(ok)}
    if op == "readMemory":
        # Memory.Read takes ONE unit per call; ReadRange exists but the CHM page
        # for it is a duplicate of Read's, so its signature is unverified and not
        # guessed at here. A byte loop is slower and certainly correct.
        #
        # Unlike the socket's ReadMemory this returns numbers, so there is no
        # %x-without-padding ambiguity to undo on the other side.
        address = req["address"]
        length = req.get("length", 1)
        if length > 4096:
            raise Exception("readMemory is capped at 4096 bytes per call (asked for %d)" % length)
        values = []
        for i in range(length):
            # _int returns None when the .NET value will not convert. Letting that
            # through would put a null inside what the caller types as number[]:
            # the "bytes" format would report it as data and a hex dump would throw
            # on null.toString(). Name the address instead.
            value = _int(debugger.Memory.Read(address + i, MemoryOption.Byte))
            if value is None:
                raise Exception(
                    "debugger.Memory.Read gave no usable value at 0x%X (byte %d of %d) -- "
                    "the range may be unmapped or unreadable in this state."
                    % (address + i, i, length))
            values.append(value)
        return {"address": address, "bytes": values}
    if op == "writeMemory":
        # Write reports refusal by returning False. Writing into unmapped space or
        # flash that was never erased does exactly that.
        address = req["address"]
        written = 0
        for value in req["bytes"]:
            if debugger.Memory.Write(address + written, value, MemoryOption.Byte) is False:
                raise Exception(
                    "debugger.Memory.Write returned False at 0x%X after %d byte(s) -- the "
                    "range may be unmapped, write-protected or unerased flash."
                    % (address + written, written))
            written += 1
        return {"address": address, "written": written}
    if op == "getRegister":
        return {"name": req["name"], "value": _int(debugger.Register.GetValue(req["name"]))}
    if op == "address":
        # Symbol / address-expression evaluation, which covers both the socket's
        # SymbolToAddress and GetSourceLineAddress ("file.c#123" is an address
        # expression too). Only works once the debug tool is connected.
        return {"expression": req["expression"],
                "address": _int(debugger.Address(req["expression"]))}
    if op == "setAddressBreak":
        bc = BreakCondition()
        # A string, not a number: Address is an address EXPRESSION, so "main" and
        # "r_main.c#64" work as well as a literal address.
        bc.Address = req["address"]
        raw = debugger.Breakpoint.Set(bc)
        return {"number": _int(raw), "raw": str(raw)}
    if op == "removeAllBreakpoints":
        removed = 0
        for info in debugger.Breakpoint.Information():
            try:
                if debugger.Breakpoint.Delete(info.Number):
                    removed += 1
            except Exception:
                pass
        return {"removed": removed}
    if op == "skipAllBreakpoints":
        # The socket had SkipAllBreakpoints; the Python API has no skip, so this is
        # enable/disable across the list. Same effect, but it is a DIFFERENT
        # mechanism: it edits each breakpoint's own enabled flag, so a breakpoint
        # added afterwards is not covered, and "unskip" re-enables everything --
        # including any that were deliberately left disabled.
        #
        # Enable/Disable report refusal by RETURNING False rather than raising --
        # the same pitfall breakpointControl below already guards. Counting a
        # refused breakpoint as touched would answer "3 skipped" while all three
        # are still live, and the caller would then be stopped by one it believes
        # is off.
        skip = bool(req["skip"])
        touched = 0
        refused = []
        for info in debugger.Breakpoint.Information():
            number = _int(info.Number)
            try:
                fn = debugger.Breakpoint.Disable if skip else debugger.Breakpoint.Enable
                if fn(info.Number):
                    touched += 1
                else:
                    refused.append(number)
            except Exception, e:
                refused.append(number)
        if refused:
            raise Exception(
                "CS+ refused to %s breakpoint(s) %s -- they are still in their previous "
                "state. %d of %d were changed."
                % ("disable" if skip else "enable",
                   ", ".join([str(n) for n in refused]), touched, touched + len(refused)))
        return {"skip": skip, "touched": touched}
    if op == "watchGet":
        # Watch.GetValue answers with a display string, not a number: it follows
        # the variable's own type, so a float comes back as a float and a struct
        # as text. Parsing is left to the caller, which knows what it asked for.
        expr = req["expression"]
        try:
            value = debugger.Watch.GetValue(expr)
        except Exception, e:
            raise Exception(_classify_read_failure(expr, "%s" % e))
        text = "" if value is None else str(value)
        if text.strip() == "":
            # Not raised when halted: the caller words an empty value itself. Only
            # a running target turns it into a possible refusal.
            tagged = _classify_read_failure(expr, "Watch.GetValue returned an empty value")
            if tagged.startswith(RUNNING_REFUSAL):
                raise Exception(tagged)
        return {"expression": expr, "value": text}
    if op == "sizeof":
        # WatchOption.Sizeof: the size in bytes from the debug information, as a
        # decimal string. Read from the symbol table, not from target memory.
        expr = req["expression"]
        value = debugger.Watch.GetValue(expr, watchOption=WatchOption.Sizeof)
        text = "" if value is None else str(value).strip()
        if text == "":
            raise Exception("Watch.GetValue(Sizeof) returned an empty value for %s" % expr)
        return {"expression": expr, "size": text}
    if op == "watchSet":
        if debugger.Watch.SetValue(req["expression"], req["value"]) is False:
            raise Exception(
                "debugger.Watch.SetValue returned False for '%s' -- the name may not "
                "resolve here, or the target may not be halted." % req["expression"])
        return {"expression": req["expression"]}
    if op == "step":
        # StepOption.Source is a source line, Instruction is one machine
        # instruction. This is a step INTO, matching the socket's StepIn.
        option = StepOption.Instruction if req.get("instruction") else StepOption.Source
        debugger.Step(option)
        return
    if op == "go":
        # GoOption.Normal: breakpoints stay enabled and this returns immediately
        # instead of blocking the loop until the target halts. Callers poll
        # IsDebugSessionRunning over the socket, exactly as they do after a resume.
        debugger.Go(GoOption.Normal)
        return
    if op == "goIgnoreBreak":
        debugger.Go(GoOption.IgnoreBreak)
        return
    if op == "stepOver":
        # Blocks until the stepped-over call returns. See runScriptCommand.
        debugger.Next()
        return
    if op == "stepOut":
        debugger.ReturnOut()
        return
    if op == "xtime":
        # The run-break timer: Go to Break, in ns unless IsCpuClock. This is the
        # same reading the socket's GetTimeMeasurementResult returns -- NOT
        # debugger.Timer.*, which is the conditional timer between two events.
        info = debugger.XTime()
        if info is None:
            return None
        return {"value": str(info.Value),
                "isCpuClock": bool(info.IsCpuClock),
                "isOverflow": bool(info.IsOverFlow)}
    if op == "where":
        # StackInfo.Number is None for the "information below might be inaccurate"
        # marker, which CS+ returns as an entry of its own rather than a flag.
        # Keeping it in place is what lets the caller tell which frames it covers.
        frames = []
        for frame in debugger.Where():
            # Convert explicitly. .NET values that survive attribute access can
            # still be unserialisable, and json.dumps failing here used to lose
            # the whole reply -- see the writer below.
            frames.append({"number": _int(frame.Number),
                           "text": str(frame.AddressInfoText)})
        return frames
    if op == "disassemble":
        rows = []
        for row in debugger.Assemble.Disassemble(req["address"], req.get("count", 1), True):
            code = None
            try:
                code = "".join(["%02X" % b for b in row.Code])
            except Exception:
                pass
            rows.append({"address": _int(row.Address), "code": code,
                         "mnemonic": str(row.Mnemonic)})
        return rows
    if op == "setDataBreak":
        bc = BreakCondition()
        bc.Address = req["address"]
        bc.BreakType = getattr(BreakType, req.get("breakType", "Access"))
        # None means "any": no data condition, any access width. Passing a value
        # narrows the break to that exact datum or width.
        bc.Data = req.get("data")
        bc.AccessSize = req.get("accessSize")
        raw = debugger.Breakpoint.Set(bc)
        return {"number": _int(raw), "raw": str(raw), "rawType": str(type(raw))}
    if op == "breakpointInformation":
        # BreakpointInfo carries Address1..Address4 -- 2..4 only for combined
        # breaks -- not a single Address field.
        rows = []
        for info in debugger.Breakpoint.Information():
            addresses = []
            for n in [1, 2, 3, 4]:
                try:
                    a = getattr(info, "Address%d" % n)
                except Exception:
                    continue
                if a is not None and str(a) != "":
                    addresses.append(str(a))
            rows.append({"number": _int(info.Number), "name": str(info.Name),
                         "enabled": bool(info.Enable), "breakType": str(info.BreakType),
                         "addresses": addresses})
        return rows
    if op == "diagBreakpointFields":
        # Diagnostic: stringify each field on its own so one bad accessor is
        # visible instead of taking the whole op down with it.
        rows = []
        for info in debugger.Breakpoint.Information():
            row = {}
            for name in ["Number", "Name", "Enable", "BreakType",
                         "Address1", "Address2", "Address3", "Address4"]:
                try:
                    row[name] = str(getattr(info, name))
                except Exception, e:
                    row[name] = "ERROR: %s" % e
            rows.append(row)
        return rows
    if op == "breakpointControl":
        # Delete/Enable/Disable all answer True/False instead of raising, and
        # omitting the number means "every breakpoint" -- so a lost number would
        # quietly turn "disable one" into "disable them all".
        number = req.get("number")
        if number is None:
            raise Exception("breakpointControl needs a breakpoint number")
        what = req["what"]
        fn = {"delete": debugger.Breakpoint.Delete,
              "enable": debugger.Breakpoint.Enable,
              "disable": debugger.Breakpoint.Disable}.get(what)
        if fn is None:
            raise Exception("unknown breakpoint action: %s" % what)
        if not fn(number):
            raise Exception(
                "CS+ returned False for %s of breakpoint %s -- there is probably no "
                "breakpoint with that number. Use list to see the current ones."
                % (what, number))
        return {"number": _int(number), "action": what}
    if op == "getIorList":
        rows = []
        for ior in debugger.GetIORList(req.get("category", "")):
            rows.append({"name": str(ior.IORName), "value": str(ior.Value),
                         "type": str(ior.Type), "size": str(ior.Size),
                         "address": str(ior.Address), "category": str(ior.Category)})
        return rows
    if op == "setActionEvent":
        ae = ActionEventCondition()
        ae.Address = req["address"]
        ae.Output = req.get("output", "")
        ae.Expression = req["expression"]
        ae.ActionEventType = ActionEventType.Printf
        raw = debugger.ActionEvent.Set(ae)
        return {"number": _int(raw), "raw": str(raw), "rawType": str(type(raw))}
    if op == "getActionEvents":
        # Draining is destructive: CS+ clears what it hands over, so a result read
        # once cannot be read again. Everything is returned in one go.
        rows = []
        for row in debugger.ActionEvent.Get():
            rows.append({"address": str(row.Address), "expression": str(row.Expression)})
        return rows
    if op == "listActionEvents":
        events = []
        for info in debugger.ActionEvent.Information():
            events.append({"number": _int(info.Number), "name": str(info.Name),
                           "enabled": bool(info.Enable), "address": str(info.Address),
                           "output": str(info.Output), "expression": str(info.Expression)})
        return events
    if op == "actionEventCapacity":
        # How many results the Python console will hold. Overflow is silent, so a
        # high-frequency address quietly loses everything past this.
        return {"getLine": _int(debugger.ActionEvent.GetLine),
                "raw": str(debugger.ActionEvent.GetLine)}
    if op == "clearActionEvents":
        removed = 0
        for info in debugger.ActionEvent.Information():
            try:
                debugger.ActionEvent.Delete(info.Number)
                removed += 1
            except Exception:
                pass
        return {"removed": removed}
    if op == "setRegister":
        # SetValue reports failure by returning False, not by raising. Letting that
        # through would make a refused write look like a successful one.
        if not debugger.Register.SetValue(req["name"], req["value"]):
            raise Exception(
                "Register.SetValue returned False for '%s' -- CS+ refused the write. "
                "The name may not be a register on this device, or the target may "
                "not be halted." % req["name"])
        return
    if op == "diagSleep":
        # Diagnostic only: a controlled block, to measure what a blocked loop
        # does to the socket without risking a real one that cannot be cancelled.
        time.sleep(req.get("ms", 1000) / 1000.0)
        return
    raise Exception("unknown op: %s" % op)

while RUNNING[0]:
    try:
        if os.path.exists(CMD_PATH):
            h = open(CMD_PATH, "r")
            raw = h.read()
            h.close()
            req = json.loads(raw)
            seq = req["seq"]
            if seq > last_seq:
                last_seq = seq
                reply = {"seq": seq, "ok": True, "error": None, "execMs": 0, "data": None}
                t0 = time.time()
                try:
                    reply["data"] = run_command(req)
                except Exception, e:
                    reply["ok"] = False
                    reply["error"] = "%s" % e
                # Measured inside the script, so the caller can tell CS+'s own cost
                # apart from the file channel's -- the two look identical from TS.
                reply["execMs"] = int((time.time() - t0) * 1000)
                # Serialise before opening the file. A value json cannot handle --
                # any .NET object that slipped through an op unconverted -- used to
                # raise out here, past the inner handler, and get swallowed by the
                # outer one: no reply, no error, just a command that timed out
                # while the loop carried on serving the next one perfectly. That is
                # a very expensive thing to debug, so it is now reported as itself.
                try:
                    encoded = json.dumps(reply)
                except Exception, e:
                    encoded = json.dumps({
                        "seq": seq, "ok": False, "execMs": reply["execMs"], "data": None,
                        "error": "the reply could not be serialised (%s). The op returned "
                                 "something that is not plain JSON -- convert .NET values "
                                 "with int()/str() inside run_command." % e})
                h = open(RESP_PATH, "w")
                h.write(encoded)
                h.close()
    except Exception:
        # A torn or half-written request; try again on the next tick. Never let
        # the loop exit -- CS+ would stay up with the session unreachable.
        pass
    time.sleep(${SCRIPT_COMMAND_POLL_MS / 1000})
`;
}

export interface DaemonConnectStatus {
    requestedTool: string | null;
    toolBefore: string | null;
    toolAfter: string | null;
    error: string | null;
    /**
     * What `server.Start()` did: "started", or "unavailable: <reason>" when the
     * Integration Service is not installed. Null from a daemon older than this
     * field, which is not the same as "it failed".
     */
    integrationService?: string | null;
}

export class DaemonError extends Error {}

/** Every daemon gets a temp directory with this prefix; see CsPlusDaemon.start. */
const DAEMON_DIR_PREFIX = "csplus-daemon-";
/** Written next to the mailbox at spawn: who started this CS+, and which pid it is. */
const OWNER_FILE = "owner.json";

interface DaemonOwner {
    serverPid: number;
    csplusPid: number | null;
}

/** process.kill(pid, 0) sends nothing; it only asks whether the pid exists. */
function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // EPERM: it exists, we just may not signal it.
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

export interface OrphanReport {
    /** CS+ pids that answered disconnect + quit, and are on their way out. */
    quitCleanly: number[];
    /** Orphaned CS+ pids that did not answer. They may still hold the emulator. */
    unanswered: number[];
    /** Daemons whose starting server is still alive: not ours to stop. */
    ownedByAnother: Array<{ csplusPid: number; serverPid: number }>;
}

/**
 * Ask orphaned daemons to disconnect the debug tool and exit, through their own
 * script channel.
 *
 * Orphans are rare: libuv puts every non-detached child in a job object that kills
 * it when the parent dies (see index.ts), so a dead server normally takes its CS+
 * with it. They happen when that job assignment fails, which libuv tolerates
 * silently for ERROR_ACCESS_DENIED. This is for that case -- and it also clears
 * the directories reaped daemons leave behind.
 *
 * Without the Integration Service the socket cannot do this, and that left an
 * orphan exactly one exit: csplus_cleanup's taskkill /F -- the action CLAUDE.md 0
 * says costs a physical USB replug. But the script channel is as
 * process-independent as the socket: whoever writes command.json in a daemon's
 * directory gets an answer. What it lacked was the socket's difference between
 * "nobody owns this" and "somebody else is using this", which owner.json records:
 *
 *   CS+ pid dead           a stale directory -- left alone
 *   starting server alive  held by another session -- left alone, reported
 *   starting server dead   an orphan -- asked to disconnect, then to quit
 *
 * Sequence numbers start from the clock, so they are above anything the orphan's
 * loop has seen (its own count started at 1). The two commands go one after the
 * other, each waiting for its reply: the mailbox has one slot, and writing quit
 * straight after disconnect would overwrite it.
 */
export async function quitOrphanDaemons(
    options: {
        exclude?: string | null;
        /** Overridable so a test can use its own directory and liveness. */
        tmp?: string;
        isAlive?: (pid: number) => boolean;
        replyTimeoutMs?: number;
    } = {},
): Promise<OrphanReport> {
    const tmp = options.tmp ?? tmpdir();
    const isAlive = options.isAlive ?? pidAlive;
    const report: OrphanReport = { quitCleanly: [], unanswered: [], ownedByAnother: [] };

    let dirs: string[];
    try {
        dirs = readdirSync(tmp).filter((d) => d.startsWith(DAEMON_DIR_PREFIX));
    } catch {
        return report;
    }

    for (const name of dirs) {
        const dir = join(tmp, name);
        if (options.exclude && dir === options.exclude) continue;

        let owner: DaemonOwner;
        try {
            owner = JSON.parse(readFileSync(join(dir, OWNER_FILE), "utf-8")) as DaemonOwner;
        } catch {
            continue; // no owner record: written before this existed, or not a daemon
        }
        if (owner.csplusPid === null || !isAlive(owner.csplusPid)) {
            // Its CS+ is gone -- usually reaped by libuv's job object when the
            // server that started it died (see index.ts). If that server is gone
            // too, nothing will ever use this directory again; without this they
            // pile up in the temp directory, one per reaped daemon.
            if (!isAlive(owner.serverPid) || owner.serverPid === process.pid) {
                await rm(dir, { recursive: true, force: true }).catch(() => undefined);
            }
            continue;
        }
        if (owner.serverPid !== process.pid && isAlive(owner.serverPid)) {
            report.ownedByAnother.push({ csplusPid: owner.csplusPid, serverPid: owner.serverPid });
            continue;
        }

        const base = Date.now();
        const timeout = options.replyTimeoutMs ?? SCRIPT_COMMAND_TIMEOUT_MS;
        const disconnected = await mailboxRoundTrip(dir, base, "disconnect", timeout);
        const quit = disconnected && (await mailboxRoundTrip(dir, base + 1, "quit", timeout));
        (quit ? report.quitCleanly : report.unanswered).push(owner.csplusPid);
        logger.warn(
            quit
                ? "Asked an orphaned CS+ daemon to disconnect and exit, over its script channel"
                : "An orphaned CS+ daemon did not answer its script channel",
            { csplusPid: owner.csplusPid, dir },
        );
    }
    return report;
}

/** One command to a daemon we did not start: write, then wait for that seq's reply. */
async function mailboxRoundTrip(
    dir: string,
    seq: number,
    op: string,
    timeoutMs: number,
): Promise<boolean> {
    const cmdPath = join(dir, "command.json");
    const respPath = join(dir, "reply.json");
    try {
        const staging = `${cmdPath}.${seq}.tmp`;
        await writeFile(staging, JSON.stringify({ seq, op }), "utf-8");
        await rename(staging, cmdPath);
    } catch {
        return false;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const reply = JSON.parse(await readFile(respPath, "utf-8")) as { seq: number };
            if (reply.seq === seq) return true;
        } catch {
            /* not written yet, or caught mid-write */
        }
        await new Promise((r) => setTimeout(r, SCRIPT_REPLY_POLL_MS));
    }
    return false;
}

/**
 * Ask whatever CS+ is listening on the socket to exit, whether or not this
 * process started it.
 *
 * The distinction matters more than it sounds. A CS+ left behind by a killed
 * parent belongs to nobody: `DebugSessionManager.stop()` cannot reach it, so the
 * only remaining option was `taskkill /F`, and a hard-killed CS+ never gets to
 * disconnect the debug tool. That leaves an E2 Lite claimed (rfp-cli `E3000204`)
 * until the USB cable is physically replugged, which is not something a remote
 * caller can do -- and `pnputil /restart-device` needs elevation, so there is no
 * software equivalent either.
 *
 * The socket is process-independent, so this reaches orphans too, and
 * `Terminatecsplus` is a real shutdown: CS+ disconnects the emulator on its way
 * out. Always try this before killing anything.
 *
 * Returns false when nothing was listening -- which usually means no CS+ is
 * running, or one is running but has already stopped servicing its socket.
 */
/**
 * Is a CS+ reachable on the socket, and is it actually ours to talk to?
 *
 * Three outcomes, and the middle one is the one that used to be invisible
 * (measured 2026-08-12):
 *
 *   "absent"   nothing accepted a TCP connection -- no CS+ is running
 *   "busy"     the connection was accepted and then nothing came back
 *   "serving"  it answered
 *
 * CS+ accepts a second TCP client in about 2ms and then never speaks to it: the
 * Integration Service only services one. So "connected" proves nothing on its
 * own, and every cross-process route through this socket fails as a silent
 * timeout while another process holds it. That is what makes
 * `terminateCsPlusOverSocket` return false -- not an absent CS+, as its own
 * comment used to assume -- and it is why `csplus_cleanup` fell back to
 * force-killing a perfectly healthy CS+ that simply belonged to somebody else.
 *
 * When this returns "busy", the process holding the socket is the only thing
 * that can shut that CS+ down cleanly. Killing it is exactly the move that
 * leaves the emulator claimed.
 */
export async function probeCsPlusSocket(
    timeoutMs = 3_000,
    /** Overridable so a test can stand up its own listener rather than fight for
        the real port, which a running CS+ may legitimately be holding. */
    port: number = DEFAULT_IS_PORT,
    host = "127.0.0.1",
): Promise<"absent" | "busy" | "serving"> {
    // Only a refused connection proves nothing is there. A timeout does not:
    // measured 2026-08-12, a second client's connect sometimes completes in 2ms
    // and then hears nothing, and sometimes does not complete at all -- both
    // while a perfectly healthy CS+ was serving its first client. Calling that
    // "absent" would be the same class of overconfident answer this probe exists
    // to replace, so anything short of a refusal counts as "something is there".
    const reachable = await new Promise<boolean>((resolve) => {
        const socket = new Socket();
        const done = (value: boolean) => {
            socket.destroy();
            resolve(value);
        };
        socket.setTimeout(timeoutMs);
        socket.once("timeout", () => done(true));
        socket.once("error", (err) => {
            done((err as NodeJS.ErrnoException).code !== "ECONNREFUSED");
        });
        socket.connect(port, host, () => done(true));
    });
    if (!reachable) return "absent";

    const client = new IsClient({ requestTimeoutMs: timeoutMs, port, host });
    try {
        await client.connect(timeoutMs);
        await client.send("IsDebugSessionRunning", timeoutMs);
        return "serving";
    } catch {
        return "busy";
    } finally {
        client.close();
    }
}

export async function terminateCsPlusOverSocket(connectTimeoutMs = 3_000): Promise<boolean> {
    const client = new IsClient({ requestTimeoutMs: 20_000 });
    try {
        await client.connect(connectTimeoutMs);
    } catch {
        return false;
    }
    try {
        await client.terminateCsPlus();
        logger.info("Asked a CS+ instance to exit over its socket");
        return true;
    } catch (err) {
        logger.warn("CS+ was listening but would not shut down cleanly", {
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    } finally {
        client.close();
    }
}

export interface ScriptCommandReply {
    seq: number;
    ok: boolean;
    error: string | null;
    /** Time spent inside CS+ itself, excluding the file channel's round trip. */
    execMs: number;
    /** Whatever the op produced, already reduced to plain JSON by the script. */
    data: unknown;
}

export interface DaemonStartOptions {
    projectPath: string;
    installationVersion?: string;
    /** How long to wait for CS+ to load the project and open the socket. */
    readyTimeoutMs?: number;
    /**
     * Switch the project to this debug tool before connecting, e.g. "E2Lite",
     * "E1Serial", "Simulator". Omit to use whatever the project already has.
     */
    debugTool?: string;
}

export interface DaemonStatus {
    running: boolean;
    projectPath: string | null;
    pid: number | null;
    port: number;
    connected: boolean;
    startedAt: string | null;
    /**
     * Which channel commands can use. "script" alone is a working daemon with no
     * Integration Service -- not a degraded one that is about to fail, which is
     * how `connected: false` on its own reads.
     */
    channels: Array<"script" | "socket">;
    integrationService: string | null;
}

export class CsPlusDaemon {
    private config: CsPlusConfig;
    private child: ChildProcess | null = null;
    private tempDir: string | null = null;
    private client: IsClient | null = null;
    private projectPath: string | null = null;
    private startedAt: Date | null = null;
    private statusPath: string | null = null;
    private connectStatus: DaemonConnectStatus | null = null;
    private cmdPath: string | null = null;
    private respPath: string | null = null;
    /** Monotonic, so a reply can be matched to the request that asked for it. */
    private cmdSeq = 0;
    /**
     * Serialises script commands. The channel is a single-slot mailbox -- one
     * command.json, one reply.json -- and the MCP SDK runs tool calls
     * concurrently, so two unserialised callers overwrite each other: the loop
     * sees only the last command written, and a reply can be replaced before its
     * caller reads it. See runScriptCommand.
     */
    private scriptQueue: Promise<unknown> = Promise.resolve();

    constructor(config: CsPlusConfig) {
        this.config = config;
    }

    status(): DaemonStatus {
        return {
            running: this.child !== null && this.child.exitCode === null,
            projectPath: this.projectPath,
            pid: this.child?.pid ?? null,
            port: DEFAULT_IS_PORT,
            connected: this.client?.connected ?? false,
            startedAt: this.startedAt?.toISOString() ?? null,
            channels: [
                ...(this.hasScriptChannel ? (["script"] as const) : []),
                ...(this.hasSocket ? (["socket"] as const) : []),
            ],
            integrationService: this.connectStatus?.integrationService ?? null,
        };
    }

    /** True when the file-based command channel is available -- i.e. CS+ is up. */
    get hasScriptChannel(): boolean {
        return this.child !== null && this.child.exitCode === null && this.cmdPath !== null;
    }

    /** True when the Integration Service socket is available as well. */
    get hasSocket(): boolean {
        return this.client?.connected === true;
    }

    /** The connected client, or an explanatory error if the daemon is not up. */
    requireClient(): IsClient {
        if (!this.client?.connected) {
            // Two very different situations, and telling them apart is the whole
            // point: CS+ may be up and perfectly usable over the script channel
            // while the socket was never available at all.
            if (this.hasScriptChannel) {
                throw new DaemonError(
                    "This operation needs the CS+ Integration Service socket, which is not " +
                        "available. CS+ itself is running and the script channel works, so " +
                        "tools built on that still do. The Integration Service is an optional " +
                        "CS+ component: probe for it with " +
                        "`CubeSuite+.exe /ps tools/probe/integration-service.py <project>.mtpj`.",
                );
            }
            throw new DaemonError(
                "No CS+ daemon is running. Start one with csplus_debug_start first.",
            );
        }
        return this.client;
    }

    async start(options: DaemonStartOptions): Promise<DaemonStatus> {
        if (this.child && this.child.exitCode === null) {
            if (this.projectPath !== options.projectPath) {
                throw new DaemonError(
                    `A CS+ daemon is already running for a different project ` +
                        `(${this.projectPath}). Stop it first with csplus_debug_stop.`,
                );
            }
            // CS+ alive but the socket gone: a command timed out and is-client tore
            // the connection down (it cannot match a late reply to its request, so
            // reusing the socket would misread it as the answer to whatever comes
            // next). Returning status() here hands back a disconnected client, and
            // the caller's next command fails with "No CS+ daemon is running" -- for
            // a call that just reported success. The socket cannot be reattached,
            // because the reason it went is that CS+ stopped servicing it, so the
            // only honest recovery is to put this CS+ down and start a fresh one.
            // `hasScriptChannel` is not redundant with the socket check: without the
            // Integration Service `client` is ALWAYS null, so testing the socket alone
            // declared every healthy socket-less daemon dead and restarted it on every
            // start() -- a ~20s relaunch plus a disconnect/reconnect of the emulator
            // each time, and every extra cycle is another chance at the wedge that has
            // no software recovery (CLAUDE.md 0).
            if (this.client?.connected || this.hasScriptChannel) return this.status();
            logger.warn("CS+ daemon is running but its connection is gone; restarting it", {
                projectPath: this.projectPath,
            });
            await this.stop();
        }

        if (!existsSync(options.projectPath)) {
            throw new DaemonError(`Project file not found: ${options.projectPath}`);
        }

        // Nothing of ours is running, but something may still be holding the port
        // -- a CS+ orphaned when a previous server process was killed. Spawning
        // past it would put two instances in a fight over one emulator, and the
        // orphan is the one holding the debug tool. Ask it to leave properly:
        // that is also the only way its emulator gets disconnected.
        if (await terminateCsPlusOverSocket(1_000)) {
            logger.warn("Found a CS+ instance from an earlier run and shut it down", {
                port: DEFAULT_IS_PORT,
            });
            await new Promise((r) => setTimeout(r, 3_000));
        }

        // The same, for daemons with no socket to be asked through. Starting past
        // one that would not leave puts two CS+ in a fight over one emulator, and
        // the new one loses -- debugger.Connect() fails -- so refuse with the reason
        // instead of starting a session that cannot work.
        const orphans = await quitOrphanDaemons({ exclude: this.tempDir });
        if (orphans.quitCleanly.length > 0) {
            await new Promise((r) => setTimeout(r, 3_000));
        }
        if (orphans.unanswered.length > 0) {
            throw new DaemonError(
                `A CS+ debug daemon from an earlier run (pid ${orphans.unanswered.join(", ")}) is ` +
                    "still running and did not answer a request to disconnect and exit. It may " +
                    "be holding the emulator. Run csplus_cleanup to see it; force-killing it " +
                    "leaves an E2 Lite claimed until the USB is replugged.",
            );
        }
        if (orphans.ownedByAnother.length > 0) {
            const o = orphans.ownedByAnother[0];
            throw new DaemonError(
                `Another MCP server (pid ${o.serverPid}) has a CS+ debug daemon running ` +
                    `(pid ${o.csplusPid}). Only that server can close its session cleanly, and ` +
                    "two debug sessions cannot share one emulator. End it there with " +
                    "csplus_debug_stop.",
            );
        }

        const exe = resolveCsPlusCliExe(this.config, options.installationVersion);
        this.tempDir = await mkdtemp(join(tmpdir(), "csplus-daemon-"));
        const scriptPath = join(this.tempDir, `${randomUUID()}.py`);
        this.statusPath = join(this.tempDir, "connect-status.json");
        this.cmdPath = join(this.tempDir, "command.json");
        this.respPath = join(this.tempDir, "reply.json");
        this.cmdSeq = 0;
        this.connectStatus = null;
        await writeFile(
            scriptPath,
            daemonScript({
                statusPath: this.statusPath,
                cmdPath: this.cmdPath,
                respPath: this.respPath,
                debugTool: options.debugTool ?? null,
            }),
            "utf-8",
        );

        logger.info("Starting CS+ daemon", { exe, projectPath: options.projectPath });
        // detached:false so the child dies with us; stdio ignored because the
        // daemon script produces no output we need.
        this.child = spawn(exe, ["/ps", scriptPath, options.projectPath], {
            windowsHide: true,
            stdio: "ignore",
        });
        // Who owns this CS+. Without it, another process finding this directory
        // could not tell an orphan (safe to ask to quit) from a daemon some other
        // live session is using (not ours to touch) -- see quitOrphanDaemons.
        await writeFile(
            join(this.tempDir, OWNER_FILE),
            JSON.stringify({ serverPid: process.pid, csplusPid: this.child.pid ?? null }),
            "utf-8",
        ).catch(() => undefined);
        this.projectPath = options.projectPath;
        this.startedAt = new Date();

        this.child.on("exit", (code) => {
            logger.info("CS+ daemon exited", { code });
            this.child = null;
            this.client?.close();
            this.client = null;
        });

        // Readiness is the FILE channel answering, not the socket. The socket needs
        // the Integration Service, which is an optional CS+ component that may not
        // be installed at all; the file channel needs only `debugger`, so it is the
        // one that is always there. Waiting on the socket here is what used to turn
        // a missing optional component into a 120-second timeout and no session --
        // and a timeout is the expensive failure (CLAUDE.md 0).
        try {
            await this.waitForScriptChannel(options.readyTimeoutMs ?? 120_000);
        } catch (err) {
            const detail = this.readConnectStatus();
            await this.stop();
            if (detail?.error) {
                throw new DaemonError(
                    `CS+ could not connect to the debug tool: ${detail.error}\n` +
                        `Debug tool: ${detail.toolAfter ?? detail.toolBefore ?? "unknown"}`,
                );
            }
            throw err;
        }

        // Now the socket, as an optimisation rather than a requirement. It is
        // already open by this point if it is coming at all -- server.Start() runs
        // before the loop the ping just reached -- so this is a short check, not
        // another long wait.
        try {
            this.client = await this.waitForSocket(SOCKET_OPTIONAL_TIMEOUT_MS);
        } catch (err) {
            this.client = null;
            logger.warn(
                "CS+ is up and serving the script channel, but its socket never opened. " +
                    "This is what a missing Integration Service looks like; tools that need " +
                    "the socket will say so.",
                {
                    integrationService: this.readConnectStatus()?.integrationService ?? null,
                    error: err instanceof Error ? err.message : String(err),
                },
            );
        }

        this.connectStatus = this.readConnectStatus();
        if (this.connectStatus?.error) {
            const detail = this.connectStatus;
            await this.stop();
            throw new DaemonError(
                `CS+ could not select the debug tool ` +
                    `(wanted ${detail.requestedTool ?? "the project default"}, ` +
                    `has ${detail.toolAfter ?? detail.toolBefore ?? "unknown"}): ${detail.error}`,
            );
        }

        return this.status();
    }

    /** What the daemon script recorded about the debug tool, if it got that far. */
    readConnectStatus(): DaemonConnectStatus | null {
        if (!this.statusPath || !existsSync(this.statusPath)) return null;
        try {
            return JSON.parse(readFileSync(this.statusPath, "utf-8")) as DaemonConnectStatus;
        } catch {
            return null;
        }
    }

    get debugToolStatus(): DaemonConnectStatus | null {
        return this.connectStatus;
    }

    /**
     * Run one command inside the daemon script, where the whole Python API is in
     * scope, and wait for it to report back.
     *
     * When the Integration Service socket is available it is faster and carries
     * what it can; without it, this is the channel for everything.
     *
     * **Commands are serialised.** The MCP SDK dispatches tool calls concurrently
     * (shared/protocol.js starts each request's handler without awaiting the
     * previous one), and the socket is protected by IsClient's queue -- this
     * channel was not. With two callers in flight, both rename into the one
     * command.json inside a single poll window and the loop only ever sees the
     * last; or both run and the second reply overwrites the first before it is
     * read. Either way one caller times out, and in the second case the command
     * DID execute -- so a write would be reported as unanswered while it landed.
     *
     * The queue cannot shorten a blocking command: while the script is inside
     * debugger.Next() it reads nothing, queue or no queue. That was already true;
     * the socket is what used to interrupt it, and without the socket nothing can.
     *
     * The request is renamed into place rather than written there, so the script
     * cannot read a half-written file. Replies are matched by sequence number,
     * which is what keeps a late reply from a previous command from being taken as
     * the answer to this one -- the same mismatch hazard the socket has, except
     * here it is cheap to rule out.
     */
    async runScriptCommand(
        op: string,
        params: Record<string, unknown> = {},
        timeoutMs = SCRIPT_COMMAND_TIMEOUT_MS,
    ): Promise<ScriptCommandReply> {
        const run = () => this.runScriptCommandNow(op, params, timeoutMs);
        // Run after whatever is ahead, whether that succeeded or failed -- one
        // caller's error must not stall every caller behind it.
        const result = this.scriptQueue.then(run, run);
        this.scriptQueue = result.catch(() => undefined);
        return result;
    }

    private async runScriptCommandNow(
        op: string,
        params: Record<string, unknown>,
        timeoutMs: number,
    ): Promise<ScriptCommandReply> {
        if (!this.child || this.child.exitCode !== null || !this.cmdPath || !this.respPath) {
            throw new DaemonError(
                "No CS+ daemon is running. Start one with csplus_debug_start first.",
            );
        }

        const seq = ++this.cmdSeq;
        const staging = `${this.cmdPath}.${seq}.tmp`;
        await writeFile(staging, JSON.stringify({ ...params, seq, op }), "utf-8");
        await rename(staging, this.cmdPath);

        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const reply = await this.readScriptReply(seq);
            if (reply) {
                if (!reply.ok) {
                    throw new DaemonError(`CS+ rejected "${op}": ${reply.error ?? "(no detail)"}`);
                }
                return reply;
            }
            if (!this.child || this.child.exitCode !== null) {
                throw new DaemonError(`CS+ exited while running "${op}".`);
            }
            if (Date.now() >= deadline) {
                throw new DaemonError(
                    `The CS+ daemon script did not answer "${op}" within ${timeoutMs}ms. ` +
                        "The socket may still work: this is the script's own command loop, " +
                        "and CS+ can stop servicing it while a modal dialog is open.",
                );
            }
            await new Promise((r) => setTimeout(r, SCRIPT_REPLY_POLL_MS));
        }
    }

    /** The reply to `seq`, or null while it has not been written yet. */
    private async readScriptReply(seq: number): Promise<ScriptCommandReply | null> {
        if (!this.respPath || !existsSync(this.respPath)) return null;
        try {
            const parsed = JSON.parse(await readFile(this.respPath, "utf-8")) as ScriptCommandReply;
            return parsed.seq === seq ? parsed : null;
        } catch {
            // Caught mid-write; the next poll will see all of it.
            return null;
        }
    }

    /**
     * Poll until the daemon script's command loop answers a ping.
     *
     * This is the readiness signal, because it is the one that holds whether or
     * not the Integration Service is installed. The status file is not enough:
     * the script writes it in its header, so it exists a moment before the loop
     * starts serving, and a command sent in that window waits out its whole
     * timeout for no reason.
     */
    private async waitForScriptChannel(timeoutMs: number): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        let lastError: unknown;

        while (Date.now() < deadline) {
            if (!this.child || this.child.exitCode !== null) {
                throw new DaemonError(
                    "CS+ exited before its script started serving commands. The project " +
                        "may have failed to load, or the daemon script may have a syntax " +
                        "error -- nothing type-checks IronPython (CLAUDE.md 1.3).",
                );
            }
            try {
                await this.runScriptCommand("ping", {}, 2_000);
                logger.info("CS+ daemon ready", { channel: "script" });
                return;
            } catch (err) {
                lastError = err;
                await new Promise((r) => setTimeout(r, 500));
            }
        }

        throw new DaemonError(
            `The CS+ daemon script did not start serving commands within ${timeoutMs}ms. ` +
                `Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
        );
    }

    /**
     * Poll until CS+ accepts a connection. It has to launch, load the project and
     * reach the script before the listener exists, which takes several seconds.
     */
    private async waitForSocket(timeoutMs: number): Promise<IsClient> {
        const deadline = Date.now() + timeoutMs;
        let lastError: unknown;

        while (Date.now() < deadline) {
            if (!this.child || this.child.exitCode !== null) {
                throw new DaemonError(
                    "CS+ exited before opening its socket. The project may have failed to load.",
                );
            }

            const client = new IsClient({ requestTimeoutMs: this.config.timeouts.scriptMs });
            try {
                await client.connect(3_000);
                logger.info("CS+ daemon ready", { port: DEFAULT_IS_PORT });
                return client;
            } catch (err) {
                lastError = err;
                client.close();
                await new Promise((r) => setTimeout(r, 1_000));
            }
        }

        throw new DaemonError(
            `CS+ did not open its socket within ${timeoutMs}ms. ` +
                `Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
        );
    }

    async stop(): Promise<void> {
        const client = this.client;
        this.client = null;

        if (client?.connected) {
            // Ask CS+ to exit cleanly so it releases the project and the emulator.
            await client.terminateCsPlus().catch(() => {
                /* fall through to the hard kill */
            });
        } else if (this.hasScriptChannel) {
            // No socket, so no Terminatecsplus -- but ending the script's loop has
            // the same effect: the /ps run finishes and CS+ closes by itself. This
            // is what keeps a socket-less daemon from having to be killed, and a
            // killed CS+ is what leaves an E2 Lite wedged (CLAUDE.md 0).
            await this.runScriptCommand("quit", {}, 5_000).catch(() => {
                /* fall through to the hard kill */
            });
        }

        const child = this.child;
        this.child = null;
        if (child && child.exitCode === null) {
            const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
            const graceful = await Promise.race([
                exited.then(() => true),
                new Promise<boolean>((r) => setTimeout(() => r(false), 10_000)),
            ]);
            if (!graceful) {
                // kill() only asks; the process is still holding the emulator until it
                // actually goes. Resolving here let the next start() spawn a CS+ that
                // then could not claim the E2 Lite -- and a half-killed CS+ never gets
                // to disconnect the debug tool, which leaves the emulator itself wedged
                // until it is physically replugged.
                child.kill();
                await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 15_000))]);
                if (child.exitCode === null) {
                    logger.warn(
                        "CS+ did not exit after being killed; it may still hold the project " +
                            "and the emulator. If the next connection fails, the emulator may " +
                            "need to be unplugged and reconnected.",
                        { pid: child.pid },
                    );
                }
            }
        }

        if (this.tempDir) {
            await rm(this.tempDir, { recursive: true, force: true }).catch(() => {
                /* best effort */
            });
            this.tempDir = null;
        }
        this.statusPath = null;
        this.cmdPath = null;
        this.respPath = null;
        this.projectPath = null;
        this.startedAt = null;
    }
}

/**
 * Process-wide daemon. CS+ is effectively single-instance for a given project, and
 * a debug session is inherently stateful, so every debug tool shares one.
 */
let shared: CsPlusDaemon | null = null;

export function getDaemon(config: CsPlusConfig): CsPlusDaemon {
    if (!shared) shared = new CsPlusDaemon(config);
    return shared;
}
