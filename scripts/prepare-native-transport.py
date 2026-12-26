"""Build the opt-in desktop SDK and stage its sidecar and notices for Tauri."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps/desktop"
BIN = DESKTOP / "src-tauri/binaries"
WINDOWS = sys.platform == "win32"


def run(*args, cwd=ROOT):
    subprocess.run(list(map(str, args)), cwd=cwd, check=True)


def stage_mesh(host, suffix, test):
    """Build only the desktop userspace helper. Include licenses from the actual dependency graph."""
    source = DESKTOP / "mesh"
    target = BIN / f"sendshuttle-mesh-{host}{suffix}"
    env = {**os.environ, "CGO_ENABLED": "0", "GOWORK": "off"}

    def go(*args, capture=False):
        result = subprocess.run(["go", *map(str, args)], cwd=source, env=env, check=True,
                                stdout=subprocess.PIPE if capture else None, encoding="utf-8")
        return result.stdout

    def mesh(*args):
        subprocess.run([sys.executable, "build.py", *args], cwd=source, env=env, check=True)

    mesh("build", target)
    run(target, "--version")
    if test:
        go("mod", "verify")
        mesh("test", "-timeout=120s", "./...")
    deps = go("list", "-mod=readonly", "-deps", "-f",
              "{{with .Module}}{{if not .Main}}{{.Path}}|{{.Version}}|{{.Dir}}{{end}}{{end}}", ".", capture=True)
    toolchain = Path(go("env", "GOROOT", capture=True).strip())
    notices = [
        "SendShuttle Mesh · AGPL-3.0-only · https://github.com/cool2528/SendShuttle\n"
        "Rebuild or replace the helper with apps/desktop/mesh/build.py.\n"
        "EasyTier is distributed under LGPL 3.0. The unmodified embedded core comes from\n"
        "https://github.com/EasyTier/EasyTier/tree/469614084533781d4352668042a31594718f604a\n"
        "SendShuttle modifies the Go SDK reactor (udp.go and listener.go) to synchronize\n"
        "readiness checks. See apps/desktop/mesh/build.py, 2026-12-25.\n"
        "The exact Go dependencies and checksums are in go.mod and go.sum.",
        "Go\n" + (toolchain / "LICENSE").read_text(encoding="utf-8"),
        (ROOT / "LICENSE").read_text(encoding="utf-8"),
        (source / "COPYING-GPL-3.0.txt").read_text(encoding="utf-8"),
    ]
    for line in sorted(set(deps.splitlines()) - {""}):
        module, version, directory = line.split("|")
        files = sorted(f for f in Path(directory).iterdir() if f.is_file() and
                       re.fullmatch(r"(?:LICENSE|LICENCE|COPYING|NOTICE)(?:[.-](?:txt|md|rst|apache|mit))?", f.name, re.I))
        if not files:
            raise SystemExit(f"Missing Go module license: {module} {version}")
        notices.append(f"{module} {version}\n" + "\n".join(f.read_text(encoding="utf-8") for f in files))
    (BIN / "native-notices/Mesh.txt").write_text("\n\n".join(notices), encoding="utf-8")
    return target


def stage_notices(source, openssl):
    rtc = source / "build-deps/libdatachannel"
    openssl_license = os.environ.get("OPENSSL_LICENSE_FILE")
    if not openssl_license:
        candidates = [openssl / "share/licenses/openssl/LICENSE.txt", openssl / "share/openssl/copyright"]
        openssl_license = next((p for p in candidates if p.is_file()), None)
    if not openssl_license:
        raise SystemExit("Set OPENSSL_LICENSE_FILE to the license shipped with this OpenSSL build")
    files = {
        "NativeP2P.txt": source / "LICENSE",
        "THIRD_PARTY_NOTICES.md": source / "THIRD_PARTY_NOTICES.md",
        "libjuice.txt": source / "third_party/libjuice/LICENSE",
        "ngtcp2.txt": source / "third_party/ngtcp2/COPYING",
        "libdatachannel.txt": rtc / "LICENSE",
        "usrsctp.md": rtc / "deps/usrsctp/LICENSE.md",
        "plog.txt": rtc / "deps/plog/LICENSE",
        "OpenSSL.txt": openssl_license,
    }
    notices = BIN / "native-notices"
    notices.mkdir(parents=True, exist_ok=True)
    for name, path in files.items():
        shutil.copyfile(path, notices / name)
    # A source ZIP can be unpacked inside another Git repository. Do not
    # attribute its binaries to the parent checkout.
    origin = "Local NativeP2P source tree without Git metadata"
    if (source / ".git").exists():
        revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
        dirty = subprocess.check_output(["git", "status", "--porcelain"], cwd=source)
        origin = "Local development build with uncommitted changes" if dirty else (
            f"https://github.com/cool2528/native-p2p/tree/{revision}")
    (notices / "SOURCE.txt").write_text(
        f"NativeP2P and modified libjuice sources: {origin}\n"
        "For libdatachannel and its dependencies see THIRD_PARTY_NOTICES.md.\n", encoding="utf-8")


def require_ice_timeout(header):
    if b"np2p_external_create_with_ice_timeout" not in header:
        raise SystemExit("NativeP2P SDK lacks silent ICE timeout support. Use the native_commit pinned in release.yml.")


def stage_sdk(archive, expected, host):
    # Validate the digest supplied by the caller before reading any archive metadata.
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != expected.lower():
        raise SystemExit("NativeP2P SDK SHA-256 mismatch")
    platforms = {
        "x86_64-pc-windows-msvc": "windows-x64",
        "x86_64-unknown-linux-gnu": "linux-x64",
        "aarch64-unknown-linux-gnu": "linux-arm64",
        "aarch64-apple-darwin": "macos-arm64",
        "x86_64-apple-darwin": "macos-x64",
    }
    build = DESKTOP / "native-transport/target" / f"sdk-{digest}"
    peer = "bin/p2p_peer" + (".exe" if WINDOWS else "")
    notices = ["NativeP2P.txt", "THIRD_PARTY_NOTICES.md", "libjuice.txt", "ngtcp2.txt",
               "libdatachannel.txt", "usrsctp.md", "plog.txt", "OpenSSL.txt", "SOURCE.txt"]
    with zipfile.ZipFile(archive) as package:
        delivery = json.loads(package.read("DELIVERY.json"))
        sdk = delivery.get("sdk", {})
        if (delivery.get("format") != "NativeP2PDelivery/v1" or delivery.get("project") != "NativeP2P"
                or not re.fullmatch(r"[a-f0-9]{40}", delivery.get("git_revision", ""))
                or not re.fullmatch(r"0\.4\.[1-9]\d*", sdk.get("version", ""))):
            raise SystemExit("NativeP2P 0.4.1 or newer 0.4.x desktop SDK required for file preparation and verification events")
        if host not in platforms or sdk.get("platform") != platforms[host] or sdk.get("peer") != peer:
            raise SystemExit(f"NativeP2P SDK does not match Rust host {host}")
        external = "include/nativep2p/external.h"
        require_ice_timeout(package.read(external) if external in package.namelist() else b"")
        libraries = sdk["libraries"]
        pattern = r"lib/[\w-]+\.lib" if WINDOWS else r"lib/lib[\w-]+\.a"
        if (not libraries or len(libraries) != len(set(libraries))
                or not all(re.fullmatch(pattern, name, re.ASCII) for name in libraries)):
            raise SystemExit("Invalid NativeP2P library list")
        records = {item["path"]: item for item in delivery["files"]}
        for name in [*libraries, peer, *("native-notices/" + n for n in notices)]:
            record = records[name]
            payload = package.read(name)
            if len(payload) != record["bytes"] or hashlib.sha256(payload).hexdigest() != record["sha256"]:
                raise SystemExit(f"Damaged SDK file: {name}")
            path = build / name
            path.parent.mkdir(exist_ok=True, parents=True)
            if not path.is_file() or path.read_bytes() != payload:
                path.write_bytes(payload)
    (build / peer).chmod(0o755)
    (BIN / "native-notices").mkdir(exist_ok=True, parents=True)
    for name in notices:
        shutil.copyfile(build / "native-notices" / name, BIN / "native-notices" / name)
    manifest = build / "nativep2p-Release.txt"
    contents = "".join(f"{build / name}\n" for name in libraries)
    if not manifest.is_file() or manifest.read_text(encoding="utf-8") != contents:
        manifest.write_text(contents, encoding="utf-8")
    print(f"Using verified NativeP2P {sdk['version']} {sdk['platform']} {delivery['git_revision']}", flush=True)
    return build


def build_sdk(args):
    source = args.source.resolve()
    openssl = args.openssl.resolve()
    build = source / "build-desktop"
    include = source / "include/nativep2p"
    if not (include / "webrtc.h").is_file():
        raise SystemExit("--source must contain a NativeP2P checkout with the WebRTC SDK")
    transfer = include / "transfer.h"
    required = ("np2p_file_preparation_step", "np2p_transfer_create_with_events")
    header = transfer.read_text(encoding="utf-8") if transfer.is_file() else ""
    if not all(api in header for api in required):
        raise SystemExit("--source requires NativeP2P 0.4.1+ with file preparation and verification events")
    external = include / "external.h"
    require_ice_timeout(external.read_bytes() if external.is_file() else b"")
    run(sys.executable, source / "scripts/prepare_webrtc.py", *([] if args.test else ["--sdk-only"]))
    extra = []
    if WINDOWS:
        extra = ["-G", "Visual Studio 17 2022", "-A", "x64", "-DOPENSSL_MSVC_STATIC_RT=OFF"]
    elif sys.platform == "darwin":
        extra = ["-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0"]
    run("cmake", "-S", source, "-B", build, "-DCMAKE_BUILD_TYPE=Release",
        "-DNATIVEP2P_ENABLE_WEBRTC=ON", "-DNATIVEP2P_BUILD_WEBRTC_PROBE=" + ("ON" if args.test else "OFF"),
        "-DOPENSSL_USE_STATIC_LIBS=ON", f"-DOPENSSL_ROOT_DIR={openssl}", *extra)
    targets = ["p2p_desktop_sdk", "p2p_peer"]
    if args.test:
        targets += ["p2p_tests", "p2p_webrtc_tests", "p2p_webrtc_probe", "p2p_ice_server"]
    run("cmake", "--build", build, "--config", "Release", "--parallel", args.jobs, "--target", *targets)
    stage_notices(source, openssl)
    return build


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument("--source", type=Path, default=ROOT.parent / "native-p2p")
    inputs.add_argument("--sdk", type=Path, help="Use a local NativeP2P desktop SDK ZIP without building C++")
    parser.add_argument("--sdk-sha256", help="Trusted SHA-256 digest of --sdk")
    parser.add_argument("--openssl", type=Path, default=os.environ.get("OPENSSL_ROOT_DIR"))
    parser.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--test", action="store_true", help="Run Go and Rust transfers and, for source builds, CTest")
    parser.add_argument("--bundle", action="store_true", help="Build a local NSIS, DMG or DEB with Tauri")
    args = parser.parse_args()
    if bool(args.sdk) != bool(args.sdk_sha256):
        parser.error("--sdk and --sdk-sha256 must be supplied together")
    if not args.sdk and not args.openssl:
        parser.error("Provide a static OpenSSL 3.5+ prefix via --openssl or OPENSSL_ROOT_DIR")
    if sys.platform == "darwin":
        os.environ["MACOSX_DEPLOYMENT_TARGET"] = "12.0"
    host = subprocess.check_output(["rustc", "-vV"], text=True).split("host: ")[1].splitlines()[0]
    suffix = ".exe" if WINDOWS else ""
    node = BIN / f"node-{host}{suffix}"
    node_license = Path(f"{node}.LICENSE")
    if args.bundle and not (node.is_file() and node_license.is_file()):
        parser.error("Run bash scripts/fetch-node-sidecar.sh to stage Node and its license before bundling")
    build = stage_sdk(args.sdk, args.sdk_sha256, host) if args.sdk else build_sdk(args)
    manifest = build / "nativep2p-Release.txt"
    for line in manifest.read_text(encoding="utf-8").splitlines():
        path = Path(line)
        if path.suffix not in (".lib", ".a") or not path.is_file():
            raise SystemExit(f"Expected a static SDK library: {path}")
    # Keep the preview's installed executables distinct from the stable app
    # and from the system Node.js executable in /usr/bin.
    shutil.copy2(build / "bin" / f"p2p_peer{suffix}", BIN / f"lumen-native-peer-{host}{suffix}")
    if node.is_file() and node_license.is_file():
        shutil.copy2(node, BIN / f"lumen-native-node-{host}{suffix}")
        shutil.copyfile(node_license, BIN / "native-notices/Node.txt")
    mesh = stage_mesh(host, suffix, args.test)
    os.environ["SENDSHUTTLE_TEST_MESH"] = str(mesh)
    os.environ["NATIVEP2P_LINK_MANIFEST"] = str(manifest)
    print(f"NATIVEP2P_LINK_MANIFEST={manifest}", flush=True)
    if os.environ.get("GITHUB_ENV"):
        with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as output:
            output.write(f"NATIVEP2P_LINK_MANIFEST={manifest}\n")
            output.write(f"SENDSHUTTLE_TEST_MESH={mesh}\n")
            if args.test and not args.sdk:
                output.write(f"NATIVEP2P_WEBRTC_PROBE={build / 'bin' / ('p2p_webrtc_probe' + suffix)}\n")
                output.write(f"NATIVEP2P_ICE_SERVER={build / 'bin' / ('p2p_ice_server' + suffix)}\n")
    if args.test:
        if not args.sdk:
            run("ctest", "--test-dir", build, "-C", "Release", "--output-on-failure", "--no-tests=error")
        run("cargo", "test", "--locked", cwd=DESKTOP / "file-io")
        run("cargo", "test", "--locked", cwd=DESKTOP / "native-transport")
        run("cargo", "build", "--locked", "--example", "room_peer", cwd=DESKTOP / "native-transport")
    if args.bundle:
        target = {"win32": "nsis", "darwin": "dmg", "linux": "deb"}[sys.platform]
        run("node", ROOT / "node_modules/@tauri-apps/cli/tauri.js", "build", "--features", "native-transport",
            "--config", "src-tauri/tauri.native.conf.json", "--bundles", target, "--", "--locked", cwd=DESKTOP)
        if args.test:
            tauri = DESKTOP / "src-tauri"
            os.environ["TAURI_CONFIG"] = (tauri / "tauri.native.conf.json").read_text(encoding="utf-8")
            run("cargo", "test", "--locked", "--features", "native-transport", cwd=tauri)


if __name__ == "__main__":
    main()
