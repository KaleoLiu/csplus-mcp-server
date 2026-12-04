# Does this CS+ installation have the Integration Service?
#
# Run as a one-shot:
#   CubeSuite+.exe /ps <this file> <any>.mtpj
#
# IronPython 2.7 (CLAUDE.md 1.3). Reads only -- it never touches the debug tool,
# so it cannot wedge an emulator. That is the point: using csplus_debug_start as
# the test costs a timeout, and a timeout costs a physical USB replug (CLAUDE.md 0).
#
# "server" undefined means Plugins\PythonConsole\integration_service is not
# installed, daemon.ts's server.Start() raises NameError, port 61246 never opens,
# and every socket-backed tool times out.
import json

out = {}

try:
    out["server_repr"] = str(server)
    out["server_methods"] = sorted([m for m in dir(server) if not m.startswith("_")])
except Exception, e:
    out["server_repr"] = "NOT AVAILABLE: %s" % e
    out["server_methods"] = []

# Present even without the Integration Service -- proves the console itself is
# healthy, so an absent "server" is the missing component and not a broken CS+.
try:
    out["debugger_repr"] = str(debugger)
except Exception, e:
    out["debugger_repr"] = "NOT AVAILABLE: %s" % e

out["ok"] = len(out["server_methods"]) > 0

print("PROBE_JSON_BEGIN")
print(json.dumps(out))
print("PROBE_JSON_END")
