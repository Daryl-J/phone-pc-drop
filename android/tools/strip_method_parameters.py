#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Strip MethodParameters attributes from compiled .class files.

JDK 21 javac emits MethodParameters with name_index=0 for synthetic outer-class
constructor arguments of inner/anonymous classes, which causes build-tools 34's
d8 (R8 8.2.2) to throw a NullPointerException during dexing. Stripping
MethodParameters attributes is safe on Android because parameter-name reflection
is unused.
"""

from __future__ import annotations

import struct
import sys
from pathlib import Path

DROPPED = "MethodParameters"


def _parse_constant_pool(buf: bytes) -> tuple[int, dict[int, str]]:
    """Return (end_offset, {cp_index: utf8_value})."""
    count = struct.unpack_from(">H", buf, 8)[0]
    pool: dict[int, str] = {}
    offset = 10
    index = 1
    while index < count:
        tag = buf[offset]
        if tag == 1:  # CONSTANT_Utf8
            length = struct.unpack_from(">H", buf, offset + 1)[0]
            pool[index] = buf[offset + 3 : offset + 3 + length].decode("utf-8", "replace")
            offset += 3 + length
        elif tag in (7, 8, 16, 19, 20):  # Class/String/MethodType/Module/Package
            offset += 3
        elif tag == 15:  # MethodHandle
            offset += 4
        elif tag in (3, 4, 9, 10, 11, 12, 17, 18):  # int/float/refs/NameAndType/dynamic
            offset += 5
        elif tag in (5, 6):  # long/double occupy two slots
            offset += 9
            index += 1
        else:
            raise ValueError(f"Unknown constant pool tag {tag} @ {offset}")
        index += 1
    return offset, pool


def _copy_attributes(buf: bytes, offset: int, pool: dict[int, str]) -> tuple[bytes, int, int]:
    """Copy attribute table while omitting DROPPED; return (bytes, next_offset, dropped_count)."""
    count = struct.unpack_from(">H", buf, offset)[0]
    offset += 2
    kept: list[bytes] = []
    dropped = 0
    for _ in range(count):
        name_index = struct.unpack_from(">H", buf, offset)[0]
        length = struct.unpack_from(">I", buf, offset + 2)[0]
        total = 6 + length
        chunk = buf[offset : offset + total]
        if len(chunk) != total:
            raise ValueError("Truncated class attribute table")
        if pool.get(name_index) == DROPPED:
            dropped += 1
        else:
            kept.append(chunk)
        offset += total
    out = struct.pack(">H", len(kept)) + b"".join(kept)
    return out, offset, dropped


def strip_class_bytes(buf: bytes) -> tuple[bytes, int]:
    """Return (stripped_bytes, dropped_attribute_count)."""
    if buf[:4] != b"\xca\xfe\xba\xbe":
        raise ValueError("Not a valid Java .class file")
    offset, pool = _parse_constant_pool(buf)
    head = buf[:offset]

    # access_flags(2) + this_class(2) + super_class(2)
    offset += 6
    interfaces = struct.unpack_from(">H", buf, offset)[0]
    offset += 2 + 2 * interfaces
    head += buf[len(head) : offset]

    dropped_total = 0
    for _section in ("fields", "methods"):
        count = struct.unpack_from(">H", buf, offset)[0]
        offset += 2
        head += struct.pack(">H", count)
        for _ in range(count):
            start = offset
            offset += 6  # access_flags, name_index, descriptor_index
            attrs, offset, dropped = _copy_attributes(buf, offset, pool)
            dropped_total += dropped
            head += buf[start : start + 6] + attrs

    attrs, offset, dropped = _copy_attributes(buf, offset, pool)
    dropped_total += dropped
    head += attrs
    if offset != len(buf):
        raise ValueError(f"Parsed offset {offset} != file size {len(buf)}")
    return head, dropped_total


def strip_file(path: Path) -> int:
    """Strip MethodParameters from a single .class file in-place."""
    data = path.read_bytes()
    out, dropped = strip_class_bytes(data)
    if dropped:
        path.write_bytes(out)
    return dropped


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("Usage: strip_method_parameters.py <classes_dir_or_file>...", file=sys.stderr)
        return 2
    total_dropped = 0
    files = 0
    for arg in argv[1:]:
        target = Path(arg)
        paths = sorted(target.rglob("*.class")) if target.is_dir() else [target]
        for path in paths:
            total_dropped += strip_file(path)
            files += 1
    print(f"[strip] {files} class files, removed {total_dropped} {DROPPED} attributes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
