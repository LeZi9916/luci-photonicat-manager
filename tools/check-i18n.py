#!/usr/bin/env python3
"""Report msgids used in the LuCI JavaScript that the catalogue does not translate."""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JS_FILES = [
    ROOT / "htdocs/luci-static/resources/photonicat.js",
    ROOT / "htdocs/luci-static/resources/view/photonicat/manager.js",
    ROOT / "htdocs/luci-static/resources/view/status/include/15_photonicat.js",
]
PO = ROOT / "po/zh_Hans/photonicat-manager.po"

# _('...') / _("...") with an optional .format(...) suffix.
CALL = re.compile(r"""\b_\(\s*(['"])((?:\\.|(?!\1).)*)\1""")

ESCAPES = { "n": "\n", "t": "\t", "r": "\r", '"': '"', "'": "'", "\\": "\\" }


def unescape(text: str) -> str:
    """Resolve the backslash escapes shared by JavaScript and PO string literals."""

    out: list[str] = []
    index = 0

    while index < len(text):
        char = text[index]
        if char == "\\" and index + 1 < len(text):
            out.append(ESCAPES.get(text[index + 1], text[index + 1]))
            index += 2
        else:
            out.append(char)
            index += 1

    return "".join(out)


def strip_quotes(value: str) -> str:
    value = value.strip()
    return unescape(value[1:-1]) if len(value) >= 2 and value[0] == '"' else value


def used_ids() -> dict[str, list[str]]:
    found: dict[str, list[str]] = {}
    for path in JS_FILES:
        source = path.read_text(encoding="utf-8")
        for match in CALL.finditer(source):
            msgid = unescape(match.group(2))
            line = source.count("\n", 0, match.start()) + 1
            found.setdefault(msgid, []).append(f"{path.name}:{line}")
    return found


def translated_ids() -> dict[str, str]:
    entries: dict[str, str] = {}
    msgid = msgstr = None
    target = None
    for raw in PO.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("msgid "):
            if msgid and msgstr:
                entries[msgid] = msgstr
            msgid, msgstr, target = strip_quotes(line[6:]), None, "id"
        elif line.startswith("msgstr "):
            msgstr, target = strip_quotes(line[7:]), "str"
        elif line.startswith('"') and target:
            body = strip_quotes(line)
            if target == "id":
                msgid = (msgid or "") + body
            else:
                msgstr = (msgstr or "") + body
        elif not line:
            target = None
    if msgid and msgstr:
        entries[msgid] = msgstr
    return entries


def main() -> int:
    used = used_ids()
    catalog = translated_ids()

    missing = {k: v for k, v in used.items() if k not in catalog or not catalog[k]}
    unused = sorted(k for k in catalog if k not in used)

    print(f"used msgids: {len(used)}   catalogue entries: {len(catalog)}")

    if missing:
        print(f"\nMISSING translations ({len(missing)}):")
        for msgid in sorted(missing):
            print(f"  {missing[msgid][0]:<28} {msgid!r}")
    else:
        print("\nall used msgids are translated")

    if unused:
        print(f"\nUNUSED catalogue entries ({len(unused)}):")
        for msgid in unused:
            print(f"  {msgid!r}")

    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
