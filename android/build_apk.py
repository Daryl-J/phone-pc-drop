#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Desktop Drop (桌面直传) — Zero-Gradle Android APK build script.

Pipeline (identical to Gradle internals, explicitly orchestrated):
    generate mipmap icons -> aapt2 compile -> aapt2 link -> javac (--release 8)
    -> strip MethodParameters -> d8 -> assemble APK -> zipalign -> apksigner -> verify

Works seamlessly on both:
  - Windows local setup (e.g. %USERPROFILE%\\smu-android-sdk or %ANDROID_HOME%)
  - Linux / GitHub Actions ubuntu-latest ($ANDROID_HOME / $ANDROID_SDK_ROOT + $JAVA_HOME)

Usage:
    python android/build_apk.py

Output:
    android/dist/desktop-drop.apk
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# --------------------------------------------------------------------------- Constants

ANDROID_DIR = Path(__file__).resolve().parent
PROJECT_DIR = ANDROID_DIR.parent
BUILD_DIR = ANDROID_DIR / "build"
DIST_DIR = ANDROID_DIR / "dist"
OUT_APK = DIST_DIR / "desktop-drop.apk"

MANIFEST = ANDROID_DIR / "AndroidManifest.xml"
RES_DIR = ANDROID_DIR / "res"
SRC_DIR = ANDROID_DIR / "src"
ICON_SOURCE = PROJECT_DIR / "public" / "icon-512.png"

MIN_SDK = "24"
TARGET_SDK = "34"

KEY_ALIAS = os.environ.get("DESKTOP_DROP_KEY_ALIAS", "desktopdrop")
STORE_PASS = os.environ.get("DESKTOP_DROP_KEYSTORE_PASS", "desktopdrop2026")
KEY_PASS = os.environ.get("DESKTOP_DROP_KEY_PASS", STORE_PASS)

ICON_SIZES = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}

SDK_DIR: Path = Path()
BUILD_TOOLS_DIR: Path = Path()
PLATFORM_JAR: Path = Path()


# --------------------------------------------------------------------------- Helpers


def log(msg: str) -> None:
    print(f"[build] {msg}", flush=True)


def die(msg: str) -> "None":
    print(f"\n[build] ERROR: {msg}\n", file=sys.stderr, flush=True)
    sys.exit(1)


def is_ci_env() -> bool:
    return (
        os.environ.get("CI", "").strip().lower() in ("1", "true", "yes")
        or os.environ.get("GITHUB_ACTIONS", "").strip().lower() == "true"
    )


def _find_tool_in_dir(directory: Path, name: str) -> Path | None:
    suffixes = [".bat", ".exe", ".cmd", ""] if os.name == "nt" else ["", ".sh"]
    for suffix in suffixes:
        cand = directory / (name + suffix)
        if cand.is_file():
            return cand
    return None


def _parse_build_tools_version(bt_dir: Path) -> tuple[int, tuple[int, ...]]:
    """Sort key preferring 34.x (or android-14) first, then highest version."""
    props = bt_dir / "source.properties"
    rev_str = ""
    if props.is_file():
        try:
            for line in props.read_text(encoding="utf-8", errors="ignore").splitlines():
                if line.startswith("Pkg.Revision="):
                    rev_str = line.split("=", 1)[1].strip()
                    break
        except OSError:
            pass
    if not rev_str:
        name = bt_dir.name.lower()
        if name == "android-14":
            rev_str = "34.0.0"
        else:
            rev_str = bt_dir.name
    nums = tuple(int(x) for x in re.findall(r"\d+", rev_str)) or (0,)
    is_34 = 1 if nums[0] == 34 else 0
    return (is_34, nums)


def _parse_platform_api(pf_dir: Path) -> tuple[int, int]:
    """Sort key preferring android-34, then highest numeric API level."""
    m = re.match(r"android-(\d+)$", pf_dir.name)
    api = int(m.group(1)) if m else 0
    is_target = 1 if api == int(TARGET_SDK) else 0
    return (is_target, api)


def resolve_sdk() -> Path:
    """Auto-detect Android SDK across Windows local install and Linux CI runners."""
    global SDK_DIR, BUILD_TOOLS_DIR, PLATFORM_JAR

    raw_candidates = [
        os.environ.get("DESKTOP_DROP_ANDROID_SDK"),
        os.environ.get("ANDROID_HOME"),
        os.environ.get("ANDROID_SDK_ROOT"),
        str(ANDROID_DIR / "sdk"),
        str(Path.home() / "smu-android-sdk"),
        str(Path.home() / "Android" / "Sdk"),
        "/usr/local/lib/android/sdk",
    ]
    candidates: list[Path] = []
    seen: set[str] = set()
    for item in raw_candidates:
        if not item:
            continue
        p = Path(item).expanduser()
        key = str(p)
        if key not in seen:
            seen.add(key)
            candidates.append(p)

    tried: list[str] = []
    for cand in candidates:
        tried.append(str(cand))
        bt_root = cand / "build-tools"
        pf_root = cand / "platforms"
        if not bt_root.is_dir() or not pf_root.is_dir():
            continue

        bt_dirs = [
            d for d in bt_root.iterdir()
            if d.is_dir()
            and _find_tool_in_dir(d, "aapt2") is not None
            and _find_tool_in_dir(d, "d8") is not None
            and _find_tool_in_dir(d, "zipalign") is not None
            and _find_tool_in_dir(d, "apksigner") is not None
        ]
        pf_dirs = [
            d for d in pf_root.iterdir()
            if d.is_dir() and (d / "android.jar").is_file()
        ]
        if not bt_dirs or not pf_dirs:
            continue

        bt_dirs.sort(key=_parse_build_tools_version)
        pf_dirs.sort(key=_parse_platform_api)

        SDK_DIR = cand
        BUILD_TOOLS_DIR = bt_dirs[-1]
        PLATFORM_JAR = pf_dirs[-1] / "android.jar"
        return cand

    die(
        "Android SDK not found (requires build-tools/*/{aapt2,d8,zipalign,apksigner} "
        "and platforms/*/android.jar).\nTried:\n  "
        + "\n  ".join(tried)
        + "\nSet ANDROID_HOME, ANDROID_SDK_ROOT, or DESKTOP_DROP_ANDROID_SDK."
    )
    raise AssertionError("unreachable")


def _has_javac(jdk_dir: Path) -> bool:
    exe = "javac.exe" if os.name == "nt" else "javac"
    return (jdk_dir / "bin" / exe).is_file()


def find_jdk() -> Path:
    """Locate JDK root containing bin/javac, java, and keytool."""
    candidates: list[Path] = [SDK_DIR / "jdk"]
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        candidates.append(Path(java_home).expanduser())

    for cand in candidates:
        if _has_javac(cand):
            return cand

    found = shutil.which("javac")
    if found:
        jdk_root = Path(found).resolve().parent.parent
        if _has_javac(jdk_root):
            return jdk_root

    die("JDK not found. Install JDK 17/21 or set JAVA_HOME / PATH.")
    raise AssertionError("unreachable")


def tool_env(jdk: Path) -> dict[str, str]:
    env = dict(os.environ)
    env["JAVA_HOME"] = str(jdk)
    env["PATH"] = str(jdk / "bin") + os.pathsep + env.get("PATH", "")
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def run(cmd: list[object], env: dict[str, str], cwd: Path | None = None) -> str:
    printable = " ".join(str(c) for c in cmd)
    log(f"$ {printable}")
    proc = subprocess.run(
        [str(c) for c in cmd],
        cwd=str(cwd) if cwd else None,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = proc.stdout or ""
    if proc.returncode != 0:
        print(out, file=sys.stderr)
        die(f"Command failed (exit={proc.returncode}): {printable}")
    return out


def tool(name: str) -> Path:
    found = _find_tool_in_dir(BUILD_TOOLS_DIR, name)
    if found is None:
        die(f"Missing build-tools executable '{name}' in {BUILD_TOOLS_DIR}")
    return found


def jdk_tool(jdk: Path, name: str) -> Path:
    exe = jdk / "bin" / (name + (".exe" if os.name == "nt" else ""))
    if exe.is_file():
        return exe
    which = shutil.which(name)
    if which:
        return Path(which)
    die(f"Missing JDK tool: {exe}")
    raise AssertionError("unreachable")


def require_tools(jdk: Path) -> None:
    missing: list[str] = []
    for name in ("java", "javac", "keytool"):
        exe = jdk / "bin" / (name + (".exe" if os.name == "nt" else ""))
        if not exe.is_file() and not shutil.which(name):
            missing.append(str(exe))
    for name in ("aapt2", "d8", "zipalign", "apksigner"):
        if _find_tool_in_dir(BUILD_TOOLS_DIR, name) is None:
            missing.append(f"{BUILD_TOOLS_DIR / name}")
    if not PLATFORM_JAR.is_file():
        missing.append(str(PLATFORM_JAR))
    if missing:
        die("Incomplete Android toolchain, missing:\n  " + "\n  ".join(missing))


def resolve_keystore() -> tuple[Path, bool]:
    """Return (keystore_path, is_ephemeral_ci).

    Order:
      1. DESKTOP_DROP_KEYSTORE env var (explicit path; on CI must already exist)
      2. On CI without DESKTOP_DROP_KEYSTORE -> android/build/ci-release.jks
      3. Local dev -> ~/.gemini/secrets/desktop-drop-android.jks
    Never touches smu-android-sdk/keystore.jks.
    """
    env_ks = os.environ.get("DESKTOP_DROP_KEYSTORE", "").strip()
    if env_ks:
        ks_path = Path(env_ks).expanduser()
        if is_ci_env() and (not ks_path.is_file() or ks_path.stat().st_size <= 1024):
            die(f"DESKTOP_DROP_KEYSTORE is set on CI but missing/invalid: {ks_path}")
        return ks_path, False

    if is_ci_env():
        return BUILD_DIR / "ci-release.jks", True

    return Path.home() / ".gemini" / "secrets" / "desktop-drop-android.jks", False


# --------------------------------------------------------------------------- Pipeline steps


def clean() -> None:
    if BUILD_DIR.exists():
        shutil.rmtree(BUILD_DIR)
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    DIST_DIR.mkdir(parents=True, exist_ok=True)


def make_icons() -> None:
    """Generate crisp ic_launcher.png mipmaps from public/icon-512.png when Pillow is present."""
    existing_all = all((RES_DIR / folder / "ic_launcher.png").is_file() for folder in ICON_SIZES)

    try:
        from PIL import Image
    except ImportError:
        if existing_all:
            log("Pillow not installed; reusing pre-generated mipmap ic_launcher.png files")
            return
        die("Pillow is required to generate mipmap icons: python -m pip install pillow")
        raise AssertionError("unreachable")

    if not ICON_SOURCE.is_file():
        if existing_all:
            log(f"Icon source missing ({ICON_SOURCE}); reusing pre-generated mipmaps")
            return
        die(f"Missing icon source: {ICON_SOURCE}")

    with Image.open(ICON_SOURCE) as im:
        base = im.convert("RGBA")
        for folder, size in ICON_SIZES.items():
            out_dir = RES_DIR / folder
            out_dir.mkdir(parents=True, exist_ok=True)
            icon = base.resize((size, size), Image.LANCZOS)
            icon.save(out_dir / "ic_launcher.png", "PNG", optimize=True)
            log(f"icon {folder}/ic_launcher.png ({size}x{size})")


def compile_resources(env: dict[str, str]) -> Path:
    out = BUILD_DIR / "res-compiled.zip"
    run([tool("aapt2"), "compile", "--dir", RES_DIR, "-o", out], env)
    return out


def link_resources(env: dict[str, str], compiled: Path) -> Path:
    out = BUILD_DIR / "base-unsigned.apk"
    run(
        [
            tool("aapt2"),
            "link",
            "-o",
            out,
            "-I",
            PLATFORM_JAR,
            "--manifest",
            MANIFEST,
            "--min-sdk-version",
            MIN_SDK,
            "--target-sdk-version",
            TARGET_SDK,
            "--auto-add-overlay",
            compiled,
        ],
        env,
    )
    return out


def strip_method_parameters(classes_dir: Path) -> int:
    sys.path.insert(0, str(ANDROID_DIR / "tools"))
    try:
        import strip_method_parameters as stripper
    finally:
        sys.path.pop(0)
    total = 0
    for path in sorted(classes_dir.rglob("*.class")):
        total += stripper.strip_file(path)
    return total


def compile_java(env: dict[str, str], jdk: Path) -> list[str]:
    classes_dir = BUILD_DIR / "classes"
    classes_dir.mkdir(parents=True, exist_ok=True)
    sources = sorted(str(p) for p in SRC_DIR.rglob("*.java"))
    if not sources:
        die(f"No .java sources found under {SRC_DIR}")

    run(
        [
            jdk_tool(jdk, "javac"),
            "-encoding",
            "UTF-8",
            "--release",
            "8",
            "-nowarn",
            "-Xlint:-options",
            "-classpath",
            PLATFORM_JAR,
            "-d",
            classes_dir,
            *sources,
        ],
        env,
    )
    class_files = sorted(str(p) for p in classes_dir.rglob("*.class"))
    log(f"javac produced {len(class_files)} .class files")
    stripped = strip_method_parameters(classes_dir)
    log(f"stripped {stripped} MethodParameters attributes")
    return class_files


def dex(env: dict[str, str], class_files: list[str]) -> Path:
    out_dir = BUILD_DIR / "dex"
    out_dir.mkdir(parents=True, exist_ok=True)
    run(
        [
            tool("d8"),
            "--release",
            "--min-api",
            MIN_SDK,
            "--lib",
            PLATFORM_JAR,
            "--output",
            out_dir,
            *class_files,
        ],
        env,
    )
    dex_file = out_dir / "classes.dex"
    if not dex_file.is_file():
        die("d8 did not produce classes.dex")
    log(f"classes.dex {dex_file.stat().st_size / 1024:.1f} KB")
    return dex_file


def assemble(base_apk: Path, dex_file: Path) -> Path:
    """Merge classes.dex into aapt2 output, keeping resources.arsc uncompressed."""
    out = BUILD_DIR / "assembled.apk"
    with zipfile.ZipFile(base_apk, "r") as zin:
        names = [n for n in zin.namelist() if n != "classes.dex"]
        with zipfile.ZipFile(out, "w") as zout:
            for name in names:
                data = zin.read(name)
                info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
                info.compress_type = (
                    zipfile.ZIP_STORED if name == "resources.arsc" else zipfile.ZIP_DEFLATED
                )
                info.external_attr = 0o644 << 16
                zout.writestr(info, data)

            info = zipfile.ZipInfo("classes.dex", date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zout.writestr(info, dex_file.read_bytes())

    log(f"assembled {out.stat().st_size / 1024:.1f} KB")
    return out


def zipalign(env: dict[str, str], apk: Path) -> Path:
    out = BUILD_DIR / "aligned.apk"
    run([tool("zipalign"), "-f", "-p", "4", apk, out], env)
    return out


def ensure_keystore(jdk: Path, env: dict[str, str], ks_path: Path, is_ephemeral_ci: bool) -> Path:
    if ks_path.is_file() and ks_path.stat().st_size > 1024:
        log(f"Reusing keystore: {ks_path}")
        return ks_path

    ks_path.parent.mkdir(parents=True, exist_ok=True)
    if ks_path.exists():
        ks_path.unlink()

    kind = "temporary CI" if is_ephemeral_ci else "local RSA-2048"
    log(f"Generating {kind} keystore at {ks_path}")
    run(
        [
            jdk_tool(jdk, "keytool"),
            "-genkeypair",
            "-keystore",
            ks_path,
            "-storetype",
            "PKCS12",
            "-alias",
            KEY_ALIAS,
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-validity",
            "10000",
            "-storepass",
            STORE_PASS,
            "-keypass",
            KEY_PASS,
            "-dname",
            "CN=Desktop Drop, OU=Mobile, O=Desktop Drop, L=Guangzhou, ST=Guangdong, C=CN",
        ],
        env,
    )
    return ks_path


def sign(env: dict[str, str], apk: Path, ks_path: Path) -> None:
    tmp = BUILD_DIR / "signed.apk"
    run(
        [
            tool("apksigner"),
            "sign",
            "--ks",
            ks_path,
            "--ks-key-alias",
            KEY_ALIAS,
            "--ks-pass",
            f"pass:{STORE_PASS}",
            "--key-pass",
            f"pass:{KEY_PASS}",
            "--min-sdk-version",
            MIN_SDK,
            "--v1-signing-enabled",
            "true",
            "--v2-signing-enabled",
            "true",
            "--v3-signing-enabled",
            "true",
            "--out",
            tmp,
            apk,
        ],
        env,
    )
    shutil.copyfile(tmp, OUT_APK)
    log(f"Signed APK -> {OUT_APK}")


def verify(env: dict[str, str]) -> tuple[str, int]:
    out = run([tool("apksigner"), "verify", "--verbose", "--print-certs", OUT_APK], env)
    print(out.strip(), flush=True)
    raw = OUT_APK.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    size_bytes = len(raw)
    size_kb = size_bytes / 1024.0
    log(f"APK size: {size_bytes} bytes ({size_kb:.1f} KB)")
    log(f"APK SHA-256: {digest}")
    return digest, size_bytes


def publish_public_update(
    version_code: int,
    version_name: str,
    sha256_hex: str,
    size_bytes: int,
) -> None:
    public_dir = PROJECT_DIR / "public"
    downloads_dir = public_dir / "downloads"
    downloads_dir.mkdir(parents=True, exist_ok=True)
    public_apk = downloads_dir / "desktop-drop.apk"
    shutil.copyfile(OUT_APK, public_apk)

    notes = os.environ.get(
        "DESKTOP_DROP_APK_NOTES",
        "支持手机端自动检查更新、SHA-256 校验安装与 PWA 自动热更新。",
    ).strip()
    manifest_payload = {
        "versionCode": version_code,
        "versionName": version_name,
        "apkUrl": "/downloads/desktop-drop.apk",
        "sha256": sha256_hex,
        "sizeBytes": size_bytes,
        "notes": notes,
    }
    manifest_path = public_dir / "app-update.json"
    manifest_path.write_text(
        json.dumps(manifest_payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    log(f"Published OTA manifest -> {manifest_path} & {public_apk}")


def read_manifest_meta() -> tuple[str, str, int]:
    text = MANIFEST.read_text(encoding="utf-8")
    pkg = re.search(r'package="([^"]+)"', text)
    ver = re.search(r'android:versionName="([^"]+)"', text)
    code = re.search(r'android:versionCode="(\d+)"', text)
    return (
        (pkg.group(1) if pkg else "?"),
        (ver.group(1) if ver else "?"),
        (int(code.group(1)) if code else 0),
    )


# --------------------------------------------------------------------------- Main


def main() -> None:
    pkg, ver, ver_code = read_manifest_meta()
    log(
        f"Package: {pkg}  version: {ver} ({ver_code})  minSdk: {MIN_SDK}  targetSdk: {TARGET_SDK}"
    )

    resolve_sdk()
    jdk = find_jdk()
    env = tool_env(jdk)
    require_tools(jdk)

    log(f"SDK:         {SDK_DIR}")
    log(f"JDK:         {jdk}")
    log(f"build-tools: {BUILD_TOOLS_DIR}")
    log(f"platform:    {PLATFORM_JAR}")

    ks_path, is_ephemeral_ci = resolve_keystore()

    clean()
    make_icons()
    compiled = compile_resources(env)
    base_apk = link_resources(env, compiled)
    class_files = compile_java(env, jdk)
    dex_file = dex(env, class_files)
    assembled = assemble(base_apk, dex_file)
    aligned = zipalign(env, assembled)
    ensure_keystore(jdk, env, ks_path, is_ephemeral_ci)
    sign(env, aligned, ks_path)
    digest, size_bytes = verify(env)
    if not is_ephemeral_ci:
        publish_public_update(ver_code, ver, digest, size_bytes)
    else:
        log("Ephemeral CI keystore detected; keeping tracked public OTA files untouched.")
    log("Build succeeded.")


if __name__ == "__main__":
    main()
