#!/usr/bin/env python3
"""Check the pcat-netled watcher by reimplementing its decision logic.

The watcher itself is POSIX shell and cannot be executed in this sandbox (WSL
and MSYS are both blocked), so this script reads the real file, asserts the
structural properties it depends on, and re-implements the two pieces of logic
that carry risk: numeric sanitising and JSON emission.

Usage::

    python tools/check-netled-watcher.py
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WATCHER = ROOT / "root/usr/libexec/pcat-netled"
INITD = ROOT / "root/etc/init.d/pcat-netled"
ACL = ROOT / "root/usr/share/rpcd/acl.d/luci-app-photonicat-manager.json"
MANAGER = ROOT / "htdocs/luci-static/resources/view/photonicat/manager.js"

failures: list[str] = []
checks = 0


def ok(condition: bool, label: str, detail: object = None) -> None:
    global checks
    checks += 1
    if condition:
        return
    failures.append(label)
    print(f"FAIL  {label}" + ("" if detail is None else f"  -> {detail!r}"))


watcher = WATCHER.read_text(encoding="utf-8")
initd = INITD.read_text(encoding="utf-8")
acl = json.loads(ACL.read_text(encoding="utf-8"))
manager = MANAGER.read_text(encoding="utf-8")


# --- 结构：watcher 必须具备的行为 ---------------------------------------

ok("STATE_FILE=/tmp/run/pcat-netled.json" in watcher, "watcher uses the /tmp/run state path")
ok('local tmp="$STATE_FILE.$$"' in watcher, "state file is written through a temporary file")
ok('mv -f "$tmp" "$STATE_FILE"' in watcher, "state file is published with an atomic rename")
ok("to_uint()" in watcher, "numeric options are sanitised by to_uint")
ok('INTERVAL=$(to_uint "$(get_opt interval)" 10)' in watcher, "interval is sanitised")
ok('strip_json()' in watcher, "free form values are sanitised for JSON")
ok('$(date +%s)' in watcher, "heartbeat timestamp is written")
ok('"pid": $$' in watcher, "watcher pid is published")

# 心跳必须每轮都刷新，不能只在状态变化时写。
tail = watcher[watcher.index("while true; do"):]
write_at = tail.index("write_state")
change_block = tail.index('if [ "$state" != "$last" ]')
ok(write_at > change_block, "heartbeat is written on every tick, outside the state-change branch")
ok(tail.count("write_state") == 2, "exactly one heartbeat write per tick", tail.count("write_state"))

# 状态必须在守护进程接受图案之后才记录。
ok(tail.index("rc=$?") < tail.index('last="$state"'), "state is recorded only after send_pattern")

# 有限循环：sleep 必须存在于主循环里。
ok(re.search(r'^\tsleep "\$INTERVAL"$', tail, re.M) is not None, "loop sleeps between ticks")


# --- 结构：init.d ------------------------------------------------------

ok("STATE_FILE=/tmp/run/pcat-netled.json" in initd, "init.d knows the state path")
ok("stop_service()" in initd, "init.d removes the state file on stop")
ok('rm -f "$STATE_FILE"' in initd, "stop_service removes the state file")


# --- 结构：ACL 与前端必须一致 ------------------------------------------

state_path = "/tmp/run/pcat-netled.json"
file_acl = acl["luci-app-photonicat-manager"]["read"].get("file", {})
ok(state_path in file_acl, "ACL grants read on the state file", file_acl)
ok(file_acl.get(state_path) == ["read"], "state file ACL is read-only", file_acl.get(state_path))
ok(manager.count(f"'{state_path}'") == 1, "the page reads exactly the ACL-granted path")
ok("'require fs';" in manager, "the page requires the fs module")


# --- 逻辑：to_uint ------------------------------------------------------

def to_uint(value: str, fallback: str) -> str:
    """Mirror of the shell function: empty or any non-digit input -> fallback."""
    if value == "" or any(char not in "0123456789" for char in value):
        return fallback
    return value


cases = [
    ("10", "10", "10"),
    ("0", "10", "0"),
    ("", "10", "10"),
    ("abc", "10", "10"),
    ("1e3", "1000", "1000"),
    ("0x10", "0", "0"),
    ("-5", "0", "0"),
    ("3.5", "0", "0"),
    ("10 ", "10", "10"),
    (" 10", "10", "10"),
    ("65535", "0", "65535"),
    ("99999999999999999999", "10", "99999999999999999999"),
]

for value, fallback, expected in cases:
    ok(to_uint(value, fallback) == expected, f"to_uint({value!r}, {fallback!r})", to_uint(value, fallback))


# --- 逻辑：strip_json ---------------------------------------------------

def strip_json(value: str) -> str:
    return value.replace('"', "").replace("\\", "")


for value, expected in [('a"b\\c', "abc"), ("223.5.5.5", "223.5.5.5"), ("", ""), ('""', "")]:
    ok(strip_json(value) == expected, f"strip_json({value!r})", strip_json(value))


# --- 逻辑：emit 的 JSON 必须可解析 -------------------------------------

def emit(state: str, mode: str, target: str, interval: str,
         applied: str, on: str, off: str, repeat: str, checked: int, pid: int) -> str:
    """Mirror of the heredoc in write_state()."""
    return (
        "{\n"
        f'\t"state": "{state}",\n'
        f'\t"mode": "{mode}",\n'
        f'\t"target": "{target}",\n'
        f'\t"interval": {interval},\n'
        f'\t"applied": {applied},\n'
        f'\t"on_time": {on},\n'
        f'\t"off_time": {off},\n'
        f'\t"repeat": {repeat},\n'
        f'\t"checked": {checked},\n'
        f'\t"pid": {pid}\n'
        "}\n"
    )


samples = [
    ("down", "ping", "192.0.2.1", "10", "1", "0", "0", "0"),
    ("up", "ping", "223.5.5.5", "10", "1", "1000", "0", "0"),
    ("up", "route", "", "30", "1", "500", "500", "0"),
    ("down", "interface", "wan", "2", "0", "200", "200", "3"),
    ("unknown", "ping", "223.5.5.5", "10", "0", "1000", "0", "0"),
]

for args in samples:
    text = emit(*args, checked=1700000000, pid=42)
    try:
        parsed = json.loads(text)
        ok(True, f"state JSON parses for {args[0]}/{args[1]}")
        ok(parsed["state"] == args[0], "state round trip")
        ok(parsed["interval"] == int(args[3]), "interval round trip")
        ok(parsed["on_time"] == int(args[5]), "on_time round trip")
    except json.JSONDecodeError as error:
        ok(False, f"state JSON parses for {args[0]}/{args[1]}", str(error))

# 敌意配置：非数字选项必须被 to_uint 拦下，JSON 仍要合法。
hostile = {
    "interval": to_uint("abc", "10"),
    "up_on": to_uint("1e3", "1000"),
    "up_off": to_uint("", "0"),
    "up_repeat": to_uint("0x10", "0"),
    "down_on": to_uint("-5", "0"),
    "down_off": to_uint("abc", "0"),
    "down_repeat": to_uint("3.5", "0"),
}
text = emit("up", "route", "", hostile["interval"], "1",
            hostile["up_on"], hostile["up_off"], hostile["up_repeat"], 1700000000, 7)
try:
    parsed = json.loads(text)
    ok(True, "state JSON parses with a hostile configuration")
    ok(parsed["interval"] == 10, "hostile interval fell back to 10", parsed["interval"])
    ok(parsed["on_time"] == 1000, "hostile on_time fell back to 1000", parsed["on_time"])
    ok(parsed["off_time"] == 0, "hostile off_time fell back to 0", parsed["off_time"])
    ok(parsed["repeat"] == 0, "hostile repeat fell back to 0", parsed["repeat"])
except json.JSONDecodeError as error:
    ok(False, "state JSON parses with a hostile configuration", str(error))

# 敌意 target：引号与反斜杠必须被清掉，否则 JSON 破损。
text = emit("up", "ping", strip_json('a"b\\c'), "10", "1", "1000", "0", "0", 1700000000, 7)
try:
    ok(json.loads(text)["target"] == "abc", "hostile target is stripped", json.loads(text)["target"])
except json.JSONDecodeError as error:
    ok(False, "hostile target is stripped", str(error))

# ubus 负载：同样的数值必须能安全嵌进 JSON。
for on, off, repeat in [("1000", "0", "0"), ("500", "500", "0"), ("200", "200", "3")]:
    payload = '{"on_time":%s,"off_time":%s,"repeat":%s}' % (on, off, repeat)
    try:
        parsed = json.loads(payload)
        ok(parsed["on_time"] == int(on), f"ubus payload parses for {on}/{off}/{repeat}")
    except json.JSONDecodeError as error:
        ok(False, f"ubus payload parses for {on}/{off}/{repeat}", str(error))

# 间隔钳制：0 与超大值都要落在 1..3600。
for raw, expected in [("0", 1), ("1", 1), ("10", 10), ("3600", 3600), ("99999", 3600)]:
    value = int(to_uint(raw, "10"))
    value = max(1, min(3600, value))
    ok(value == expected, f"interval clamp {raw}", value)

ok(re.search(r'\[ "\$INTERVAL" -ge 1 \] \|\| INTERVAL=1', watcher) is not None, "watcher clamps a zero interval")
ok(re.search(r'\[ "\$INTERVAL" -le 3600 \] \|\| INTERVAL=3600', watcher) is not None, "watcher clamps a huge interval")


# --- 结果 ---------------------------------------------------------------

print(f"{'FAILED' if failures else 'PASSED'}: {checks - len(failures)}/{checks} checks")
sys.exit(1 if failures else 0)
