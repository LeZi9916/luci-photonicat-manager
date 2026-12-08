#!/usr/bin/env python3
"""Build OpenWrt packages for luci-app-photonicat-manager.

The script produces both package formats used by OpenWrt:

* ``ipk`` for opkg, a gzip compressed tar archive with ``./debian-binary``,
  ``./data.tar.gz`` and ``./control.tar.gz``. OpenWrt builds ipk files this way
  and the opkg on the tested Photonicat device rejects the classic ``ar``
  layout with ``Malformed package file``.
* ``apk`` for apk-tools, two concatenated gzip streams: the control segment
  with ``.PKGINFO`` followed by the data segment.

Only the Python standard library is used, so the script runs on Linux, macOS and
Windows and does not need ``ar``, ``tar``, ``gzip`` or ``apk`` on the build
host. When ``apk`` is available the apk package is produced with ``apk mkpkg``
instead of the built-in writer.

Example::

    python3 build_packages.py --version 1.0.0 --out dist --verify
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import os
import shutil
import struct
import subprocess
import sys
import tarfile
import time
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Sequence

APK_CONTROL_NAME = ".PKGINFO"

# Files of the payload, relative to the package root, with their install mode.
HTDOCS_PREFIX = "htdocs/luci-static/resources/"
ROOT_PREFIX = "root/"

# Configuration files that opkg must not overwrite on upgrade.
CONFFILES = ("/etc/config/pcat-netled",)

# The maintainer scripts clear the LuCI index cache, reload rpcd so the new
# ACL and menu appear, and make the LED watcher known to procd. The watcher
# itself stays inactive until "enabled" is set in its configuration.
POSTINST = """\
#!/bin/sh
[ -n "${IPKG_INSTROOT}" ] || {
	rm -f /tmp/luci-indexcache.*
	rm -rf /tmp/luci-modulecache/
	killall -HUP rpcd 2>/dev/null
	[ -x /etc/init.d/pcat-netled ] && /etc/init.d/pcat-netled enable
	exit 0
}
"""

PRERM = """\
#!/bin/sh
[ -n "${IPKG_INSTROOT}" ] || {
	rm -f /tmp/luci-indexcache.*
	rm -rf /tmp/luci-modulecache/
	killall -HUP rpcd 2>/dev/null
	exit 0
}
"""

# Directory the LuCI runtime reads translation catalogs from, and the language
# code of the shipped catalogue. The runtime maps zh_Hans to zh-cn.
I18N_DIR = "usr/lib/lua/luci/i18n"
I18N_BASENAME = "photonicat-manager"
I18N_LANG = "zh-cn"


def sfh_hash(data: bytes) -> int:
    """Hash a string the way ``sfh_hash()`` in luci-base does.

    The function is the SuperFastHash by Paul Hsieh; ``lmo_canon_hash()`` calls
    it with ``init`` equal to the length of the canonicalised key.
    """

    length = len(data)
    hash_value = length & 0xFFFFFFFF
    tmp = 0
    index = 0
    remaining = length & 3
    length >>= 2

    for _ in range(length):
        hash_value = (hash_value + (data[index] | (data[index + 1] << 8))) & 0xFFFFFFFF
        tmp = ((data[index + 2] | (data[index + 3] << 8)) << 11) ^ hash_value
        hash_value = ((hash_value << 16) ^ tmp) & 0xFFFFFFFF
        index += 4
        hash_value = (hash_value + (hash_value >> 11)) & 0xFFFFFFFF

    if remaining == 3:
        hash_value = (hash_value + (data[index] | (data[index + 1] << 8))) & 0xFFFFFFFF
        hash_value ^= (hash_value << 16) & 0xFFFFFFFF
        # The C code casts this byte to signed char before shifting.
        signed_byte = data[index + 2] - 256 if data[index + 2] >= 128 else data[index + 2]
        hash_value ^= (signed_byte << 18) & 0xFFFFFFFF
        hash_value = (hash_value + (hash_value >> 11)) & 0xFFFFFFFF
    elif remaining == 2:
        hash_value = (hash_value + (data[index] | (data[index + 1] << 8))) & 0xFFFFFFFF
        hash_value ^= (hash_value << 11) & 0xFFFFFFFF
        hash_value = (hash_value + (hash_value >> 17)) & 0xFFFFFFFF
    elif remaining == 1:
        hash_value = (hash_value + data[index]) & 0xFFFFFFFF
        hash_value ^= (hash_value << 10) & 0xFFFFFFFF
        hash_value = (hash_value + (hash_value >> 1)) & 0xFFFFFFFF

    hash_value ^= (hash_value << 3) & 0xFFFFFFFF
    hash_value = (hash_value + (hash_value >> 5)) & 0xFFFFFFFF
    hash_value ^= (hash_value << 4) & 0xFFFFFFFF
    hash_value = (hash_value + (hash_value >> 17)) & 0xFFFFFFFF
    hash_value ^= (hash_value << 25) & 0xFFFFFFFF
    hash_value = (hash_value + (hash_value >> 6)) & 0xFFFFFFFF

    return hash_value & 0xFFFFFFFF


def unquote_po(line: str) -> str:
    """Extract and unescape the quoted string of one PO line."""

    start = line.find('"')
    end = line.rfind('"')

    if start < 0 or end <= start:
        return ""

    body = line[start + 1 : end]
    result = bytearray()
    escaped = False

    for char in body:
        if escaped:
            result += {"n": b"\n", "t": b"\t", "r": b"\r", '"': b'"', "\\": b"\\"}.get(char, char.encode("utf-8"))
            escaped = False
        elif char == "\\":
            escaped = True
        else:
            result += char.encode("utf-8")

    return result.decode("utf-8")


def parse_po(text: str) -> list[tuple[str, str]]:
    """Parse a PO catalogue into ``(msgid, msgstr)`` pairs.

    Only the singular form is supported, which is all this package ships.
    Entries with an empty translation are skipped, exactly like ``po2lmo``.
    """

    entries: list[tuple[str, str]] = []
    msgid: str | None = None
    msgstr: str | None = None
    target: str | None = None

    def flush() -> None:
        if msgid and msgstr and msgid != msgstr:
            entries.append((msgid, msgstr))

    for raw in text.splitlines():
        line = raw.strip()

        if line.startswith("msgid "):
            flush()
            msgid, msgstr, target = unquote_po(line), None, "id"
        elif line.startswith("msgstr "):
            msgstr, target = unquote_po(line), "str"
        elif line.startswith('"') and target:
            if target == "id":
                msgid = (msgid or "") + unquote_po(line)
            else:
                msgstr = (msgstr or "") + unquote_po(line)
        elif not line:
            target = None

    flush()

    return entries


def build_lmo(entries: Sequence[tuple[str, str]]) -> bytes:
    """Compile translation entries into an lmo archive.

    The layout matches ``po2lmo``: the padded value strings, then an index of
    ``key_id, val_id, offset, length`` quadruples sorted by key, then the offset
    of the index. All integers are stored in network byte order.
    """

    body = bytearray()
    index: list[tuple[int, int, int, int]] = []

    for msgid, msgstr in entries:
        key = msgid.encode("utf-8")
        value = msgstr.encode("utf-8")
        key_id = sfh_hash(key)
        val_id = sfh_hash(value)

        if key_id == val_id:
            continue

        # po2lmo stores the number of plural forms as val_id; a singular
        # translation has exactly one form.
        index.append((key_id, 1, len(body), len(value)))
        body += value
        body += b"\0" * ((4 - (len(value) % 4)) % 4)

    if not body:
        return b""

    index.sort()

    out = bytearray(body)

    for key_id, val_id, offset, length in index:
        out += struct.pack(">IIII", key_id, val_id, offset, length)

    out += struct.pack(">I", len(body))

    return bytes(out)


@dataclass(frozen=True)
class PackageFile:
    """One file of the package payload."""

    path: str
    content: bytes
    mode: int


@dataclass(frozen=True)
class PackageMetadata:
    """Control metadata shared by both package formats."""

    name: str
    version: str
    architecture: str
    depends: tuple[str, ...]
    maintainer: str
    description: str
    section: str
    homepage: str
    build_date: int
    installed_size: int


def parse_args(argv: Sequence[str]) -> argparse.Namespace:
    """Parse the command line."""

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", type=Path, default=Path(__file__).parent, help="package source directory")
    parser.add_argument("--version", default="1.0.0", help="package version (default: 1.0.0)")
    parser.add_argument("--name", default="luci-app-photonicat-manager", help="package name")
    parser.add_argument("--arch", default="all", help="OpenWrt architecture")
    parser.add_argument("--depends", default="luci-base,luci-mod-status", help="comma separated dependencies")
    parser.add_argument("--maintainer", default="LeZi", help="package maintainer")
    parser.add_argument(
        "--description",
        default="LuCI support for the Photonicat power management daemon",
        help="one line package description",
    )
    parser.add_argument("--section", default="luci", help="opkg section")
    parser.add_argument("--homepage", default="https://github.com/LeZi9916/luci-photonicat-manager", help="project home page")
    parser.add_argument("--out", default=Path("dist"), type=Path, help="output directory")
    parser.add_argument("--format", default="ipk,apk", help="comma separated list of formats to build")
    parser.add_argument("--source-date-epoch", type=int, default=None, help="fixed timestamp for reproducible builds")
    parser.add_argument("--verify", action="store_true", help="print the structure of every built package")
    return parser.parse_args(argv)


def split_list(value: str) -> tuple[str, ...]:
    """Split a comma separated option value into a tuple."""

    return tuple(item.strip() for item in value.split(",") if item.strip())


def collect_payload(source: Path) -> list[PackageFile]:
    """Collect the files that go into the data segment.

    Everything below ``htdocs/`` is installed below ``/www`` and everything
    below ``root/`` below ``/``, which is the layout the OpenWrt buildroot uses
    for LuCI packages.

    The translations below ``po/`` are compiled here, because a package built
    outside the OpenWrt buildroot has no ``po2lmo`` available.
    """

    payload: list[PackageFile] = []

    for prefix, target_root in ((HTDOCS_PREFIX, "www/luci-static/resources/"), (ROOT_PREFIX, "")):
        directory = source / prefix

        if not directory.is_dir():
            raise SystemExit(f"missing directory: {directory}")

        for item in sorted(directory.rglob("*")):
            if not item.is_file():
                continue

            relative = item.relative_to(directory).as_posix()

            # The executable bit of the build host is not meaningful on
            # Windows, so scripts are recognised by their install path.
            executable = (
                relative.startswith("etc/init.d/") or
                relative.startswith("usr/libexec/") or
                os.access(item, os.X_OK)
            )

            mode = 0o755 if executable else 0o644
            payload.append(PackageFile(f"{target_root}{relative}", item.read_bytes(), mode))

    po_file = source / "po" / "zh_Hans" / f"{I18N_BASENAME}.po"

    if not po_file.is_file():
        raise SystemExit(f"missing translation catalogue: {po_file}")

    lmo = build_lmo(parse_po(po_file.read_text(encoding="utf-8")))

    if not lmo:
        raise SystemExit(f"the translation catalogue {po_file} produced no entries")

    payload.append(PackageFile(f"{I18N_DIR}/{I18N_BASENAME}.{I18N_LANG}.lmo", lmo, 0o644))

    if not payload:
        raise SystemExit("the payload is empty")

    return payload


def make_metadata(args: argparse.Namespace, payload: Iterable[PackageFile]) -> PackageMetadata:
    """Build the control metadata from the command line and the payload."""

    return PackageMetadata(
        name=args.name,
        version=args.version,
        architecture=args.arch,
        depends=split_list(args.depends),
        maintainer=args.maintainer,
        description=args.description,
        section=args.section,
        homepage=args.homepage,
        build_date=args.source_date_epoch if args.source_date_epoch is not None else int(time.time()),
        installed_size=sum(len(item.content) for item in payload),
    )


def render_control(metadata: PackageMetadata) -> bytes:
    """Render the opkg ``control`` file."""

    lines = [
        f"Package: {metadata.name}",
        f"Version: {metadata.version}",
    ]

    if metadata.depends:
        lines.append("Depends: " + ", ".join(metadata.depends))

    lines += [
        f"Section: {metadata.section}",
        f"Architecture: {metadata.architecture}",
        f"Maintainer: {metadata.maintainer}",
        f"Homepage: {metadata.homepage}",
        f"Installed-Size: {metadata.installed_size}",
        f"Description: {metadata.description}",
    ]

    return ("\n".join(lines) + "\n").encode("utf-8")


def render_pkginfo(metadata: PackageMetadata, data_hash: str | None) -> bytes:
    """Render the apk ``.PKGINFO`` file.

    ``data_hash`` is the SHA-1 of the data segment. It is omitted when the file
    is handed to ``apk mkpkg``, which computes the value itself.
    """

    lines = [
        f"pkgname = {metadata.name}",
        f"pkgver = {metadata.version}",
        f"pkgdesc = {metadata.description}",
        f"url = {metadata.homepage}",
        f"builddate = {metadata.build_date}",
        f"packager = {metadata.maintainer}",
        f"size = {metadata.installed_size}",
        f"arch = {metadata.architecture}",
        f"origin = {metadata.name}",
    ]

    if data_hash is not None:
        lines.append(f"datahash = {data_hash}")

    lines += [f"depend = {item}" for item in metadata.depends]

    return ("\n".join(lines) + "\n").encode("utf-8")


def tar_gzip(entries: Sequence[tuple[str, bytes, int]], build_date: int, directories: Sequence[str] = ()) -> bytes:
    """Write a gzip compressed ustar archive with the supplied directories and file entries.

    The directories are written first as directory members, so package managers
    create them instead of treating them as empty files.
    """

    tar_buffer = io.BytesIO()

    with tarfile.open(fileobj=tar_buffer, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name in directories:
            info = tarfile.TarInfo(name)
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            info.mtime = build_date
            info.uid = 0
            info.gid = 0
            info.uname = "root"
            info.gname = "root"
            archive.addfile(info)

        for name, content, mode in entries:
            info = tarfile.TarInfo(name)
            info.size = len(content)
            info.mode = mode
            info.mtime = build_date
            info.uid = 0
            info.gid = 0
            info.uname = "root"
            info.gname = "root"
            archive.addfile(info, io.BytesIO(content))

    gzip_buffer = io.BytesIO()

    with gzip.GzipFile(fileobj=gzip_buffer, mode="wb", mtime=build_date) as compressor:
        compressor.write(tar_buffer.getvalue())

    return gzip_buffer.getvalue()


def payload_directories(payload: Sequence[PackageFile]) -> list[str]:
    """Return the parent directories of the payload, parents first."""

    directories: list[str] = []
    seen: set[str] = set()

    for item in payload:
        parts = item.path.split("/")[:-1]

        for index in range(1, len(parts) + 1):
            directory = "/".join(parts[:index])

            if directory not in seen:
                seen.add(directory)
                directories.append(directory)

    return directories


def payload_files(payload: Sequence[PackageFile]) -> list[tuple[str, bytes, int]]:
    """Return the payload files as ``(name, content, mode)`` tuples."""

    return [(item.path, item.content, item.mode) for item in payload]


def ipk_name(name: str) -> str:
    """Return the ``./`` prefixed name used inside ipk segments."""

    return name if name == "." else f"./{name}"


def build_ipk(metadata: PackageMetadata, payload: Sequence[PackageFile]) -> bytes:
    """Build an opkg package.

    The package is a gzip compressed tar archive that holds ``./debian-binary``,
    ``./data.tar.gz`` and ``./control.tar.gz``, which is the layout OpenWrt
    uses.
    """

    control_entries = [
        ("control", render_control(metadata), 0o644),
        ("conffiles", ("\n".join(CONFFILES) + "\n").encode("utf-8"), 0o644),
        ("postinst", POSTINST.encode("utf-8"), 0o755),
        ("prerm", PRERM.encode("utf-8"), 0o755),
    ]

    data_segment = tar_gzip(
        [(ipk_name(name), content, mode) for name, content, mode in payload_files(payload)],
        metadata.build_date,
        ["."] + [ipk_name(name) for name in payload_directories(payload)],
    )

    control_segment = tar_gzip(
        [(ipk_name(name), content, mode) for name, content, mode in control_entries],
        metadata.build_date,
        ["."],
    )

    entries = [
        ("./debian-binary", b"2.0\n", 0o644),
        ("./data.tar.gz", data_segment, 0o644),
        ("./control.tar.gz", control_segment, 0o644),
    ]

    return tar_gzip(entries, metadata.build_date)


def build_apk(metadata: PackageMetadata, payload: Sequence[PackageFile]) -> bytes:
    """Build an apk-tools package without invoking ``apk``."""

    data_segment = tar_gzip(payload_files(payload), metadata.build_date, payload_directories(payload))
    data_hash = hashlib.sha1(data_segment).hexdigest()

    control_entries = [
        (APK_CONTROL_NAME, render_pkginfo(metadata, data_hash), 0o644),
        (".post-install", POSTINST.encode("utf-8"), 0o755),
        (".pre-deinstall", PRERM.encode("utf-8"), 0o755),
    ]

    control_segment = tar_gzip(control_entries, metadata.build_date)

    return control_segment + data_segment


def build_apk_with_tool(metadata: PackageMetadata, payload: Sequence[PackageFile], out_file: Path) -> bool:
    """Try to build the apk package with ``apk mkpkg``; return whether it worked."""

    apk = shutil.which("apk")

    if apk is None:
        return False

    staging = out_file.parent / f".{metadata.name}-apk-stage"
    info_file = out_file.parent / f".{metadata.name}-pkginfo"

    try:
        if staging.exists():
            shutil.rmtree(staging)

        for item in payload:
            target = staging / item.path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(item.content)
            os.chmod(target, item.mode)

        for name, content in ((".post-install", POSTINST), (".pre-deinstall", PRERM)):
            target = staging / name
            target.write_bytes(content.encode("utf-8"))
            os.chmod(target, 0o755)

        info_file.write_bytes(render_pkginfo(metadata, None))

        result = subprocess.run(
            [apk, "mkpkg", "--files", str(staging), "--info", str(info_file), "--output", str(out_file)],
            capture_output=True,
            text=True,
            check=False,
        )

        if result.returncode != 0:
            print(f"apk mkpkg failed, falling back to the built-in writer: {result.stderr.strip()}", file=sys.stderr)
            return False

        return True
    except OSError as exception:
        print(f"apk mkpkg could not run, falling back to the built-in writer: {exception}", file=sys.stderr)
        return False
    finally:
        shutil.rmtree(staging, ignore_errors=True)
        info_file.unlink(missing_ok=True)


def tar_names(segment: bytes) -> list[str]:
    """List the entry names of a gzip compressed tar archive."""

    with tarfile.open(fileobj=io.BytesIO(segment), mode="r:gz") as archive:
        return archive.getnames()


def read_tar_file(segment: bytes, name: str) -> bytes:
    """Read one file from a gzip compressed tar archive.

    Both ``name`` and ``./name`` are accepted, because ipk segments prefix
    their entries.
    """

    with tarfile.open(fileobj=io.BytesIO(segment), mode="r:gz") as archive:
        for candidate in (name, f"./{name}"):
            try:
                member = archive.getmember(candidate)
            except KeyError:
                continue

            handle = archive.extractfile(member)

            if handle is not None:
                return handle.read()

    raise KeyError(f"{name} not found in the archive")


def verify_ipk(path: Path) -> None:
    """Print the structure of an ipk package."""

    with tarfile.open(path, mode="r:gz") as archive:
        names = archive.getnames()
        print(f"ipk members: {names}")

        for name in names:
            handle = archive.extractfile(name)

            if handle is None:
                continue

            content = handle.read()
            base = name.rsplit("/", 1)[-1]

            if not base.endswith(".tar.gz"):
                print(f"  {base}: {content.decode('utf-8', 'replace').strip()}")
                continue

            print(f"  {base}: {tar_names(content)}")

            if base.startswith("control"):
                print("  --- control ---")
                print(read_tar_file(content, "control").decode("utf-8").rstrip())


def split_gzip_streams(data: bytes) -> list[bytes]:
    """Split a concatenation of gzip members into the individual members."""

    streams: list[bytes] = []
    offset = 0

    while offset < len(data):
        decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
        decompressor.decompress(data[offset:])
        consumed = len(data) - offset - len(decompressor.unused_data)

        if consumed <= 0:
            raise ValueError("truncated gzip stream")

        streams.append(data[offset : offset + consumed])
        offset += consumed

    return streams


def verify_apk(path: Path) -> None:
    """Print the structure of an apk package."""

    streams = split_gzip_streams(path.read_bytes())
    print(f"apk gzip streams: {len(streams)}")

    control = streams[0]
    print(f"  control segment: {tar_names(control)}")
    pkginfo = read_tar_file(control, APK_CONTROL_NAME).decode("utf-8")
    print("  --- .PKGINFO ---")
    print(pkginfo.rstrip())

    if len(streams) < 2:
        return

    data_segment = streams[1]
    print(f"  data segment: {tar_names(data_segment)}")

    declared = next((line.split("=", 1)[1].strip() for line in pkginfo.splitlines() if line.startswith("datahash")), None)

    if declared is not None:
        actual = hashlib.sha1(data_segment).hexdigest()
        print(f"  datahash declared={declared} actual={actual} match={declared == actual}")


def main(argv: Sequence[str]) -> int:
    """Entry point."""

    args = parse_args(argv)
    formats = split_list(args.format)

    for item in formats:
        if item not in ("ipk", "apk"):
            raise SystemExit(f"unsupported format: {item}")

    payload = collect_payload(args.source)
    metadata = make_metadata(args, payload)

    args.out.mkdir(parents=True, exist_ok=True)
    built: list[Path] = []

    if "ipk" in formats:
        ipk_path = args.out / f"{metadata.name}_{metadata.version}_{metadata.architecture}.ipk"
        ipk_path.write_bytes(build_ipk(metadata, payload))
        built.append(ipk_path)

    if "apk" in formats:
        apk_path = args.out / f"{metadata.name}-{metadata.version}.apk"

        if not build_apk_with_tool(metadata, payload, apk_path):
            apk_path.write_bytes(build_apk(metadata, payload))
            print("note: the apk package was written by the built-in writer; verify it with 'apk add --allow-untrusted' on the target")

        built.append(apk_path)

    for path in built:
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        print(f"{path}  {path.stat().st_size} bytes  sha256={digest}")

        if args.verify:
            if path.suffix == ".ipk":
                verify_ipk(path)
            else:
                verify_apk(path)

    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
