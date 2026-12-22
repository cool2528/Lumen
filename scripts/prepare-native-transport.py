"""Build the opt-in desktop SDK and stage its sidecar and notices for Tauri."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps/desktop"
BIN = DESKTOP / "src-tauri/binaries"
WINDOWS = sys.platform == "win32"


def run(*args, cwd=ROOT):
    subprocess.run(list(map(str, args)), cwd=cwd, check=True)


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
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain"], cwd=source)
    origin = "Local development build with uncommitted changes" if dirty else (
        f"https://github.com/cool2528/native-p2p/tree/{revision}")
    (notices / "SOURCE.txt").write_text(
        f"NativeP2P and modified libjuice sources: {origin}\n"
        "For libdatachannel and its dependencies see THIRD_PARTY_NOTICES.md.\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=ROOT.parent / "native-p2p")
    parser.add_argument("--openssl", type=Path, default=os.environ.get("OPENSSL_ROOT_DIR"))
    parser.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--test", action="store_true", help="Run CTest and Rust transfers, build the browser fixtures")
    parser.add_argument("--bundle", action="store_true", help="Build a local NSIS, DMG or DEB with Tauri")
    args = parser.parse_args()
    if not args.openssl:
        parser.error("Provide a static OpenSSL 3.5+ prefix via --openssl or OPENSSL_ROOT_DIR")
    source = args.source.resolve()
    openssl = args.openssl.resolve()
    build = source / "build-desktop"
    if not (source / "include/nativep2p/webrtc.h").is_file():
        parser.error("--source must contain a NativeP2P checkout with the WebRTC SDK")
    host = subprocess.check_output(["rustc", "-vV"], text=True).split("host: ")[1].splitlines()[0]
    suffix = ".exe" if WINDOWS else ""
    node = BIN / f"node-{host}{suffix}"
    node_license = Path(f"{node}.LICENSE")
    if args.bundle and not (node.is_file() and node_license.is_file()):
        parser.error("Run bash scripts/fetch-node-sidecar.sh to stage Node and its license before bundling")
    run(sys.executable, source / "scripts/prepare_webrtc.py", *([] if args.test else ["--sdk-only"]))
    extra = []
    if WINDOWS:
        extra = ["-G", "Visual Studio 17 2022", "-A", "x64", "-DOPENSSL_MSVC_STATIC_RT=OFF"]
    elif sys.platform == "darwin":
        extra = ["-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0"]
        os.environ["MACOSX_DEPLOYMENT_TARGET"] = "12.0"
    run("cmake", "-S", source, "-B", build, "-DCMAKE_BUILD_TYPE=Release",
        "-DNATIVEP2P_ENABLE_WEBRTC=ON", "-DNATIVEP2P_BUILD_WEBRTC_PROBE=" + ("ON" if args.test else "OFF"),
        "-DOPENSSL_USE_STATIC_LIBS=ON", f"-DOPENSSL_ROOT_DIR={openssl}", *extra)
    targets = ["p2p_desktop_sdk", "p2p_peer"]
    if args.test:
        targets += ["p2p_tests", "p2p_webrtc_tests", "p2p_webrtc_probe", "p2p_ice_server"]
    run("cmake", "--build", build, "--config", "Release", "--parallel", args.jobs, "--target", *targets)
    manifest = build / "nativep2p-Release.txt"
    for line in manifest.read_text(encoding="utf-8").splitlines():
        path = Path(line)
        if path.suffix not in (".lib", ".a") or not path.is_file():
            raise SystemExit(f"Expected a static SDK library: {path}")
    stage_notices(source, openssl)
    # Keep the preview's installed executables distinct from the stable app
    # and from the system Node.js executable in /usr/bin.
    shutil.copy2(build / "bin" / f"p2p_peer{suffix}", BIN / f"lumen-native-peer-{host}{suffix}")
    if node.is_file() and node_license.is_file():
        shutil.copy2(node, BIN / f"lumen-native-node-{host}{suffix}")
        shutil.copyfile(node_license, BIN / "native-notices/Node.txt")
    os.environ["NATIVEP2P_LINK_MANIFEST"] = str(manifest)
    print(f"NATIVEP2P_LINK_MANIFEST={manifest}", flush=True)
    if os.environ.get("GITHUB_ENV"):
        with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as output:
            output.write(f"NATIVEP2P_LINK_MANIFEST={manifest}\n")
            if args.test:
                output.write(f"NATIVEP2P_WEBRTC_PROBE={build / 'bin' / ('p2p_webrtc_probe' + suffix)}\n")
                output.write(f"NATIVEP2P_ICE_SERVER={build / 'bin' / ('p2p_ice_server' + suffix)}\n")
    if args.test:
        run("ctest", "--test-dir", build, "-C", "Release", "--output-on-failure")
        run("cargo", "test", "--locked", cwd=DESKTOP / "file-io")
        run("cargo", "test", "--locked", cwd=DESKTOP / "native-transport")
        run("cargo", "build", "--locked", "--example", "room_peer", cwd=DESKTOP / "native-transport")
    if args.bundle:
        target = {"win32": "nsis", "darwin": "dmg", "linux": "deb"}[sys.platform]
        run("node", ROOT / "node_modules/@tauri-apps/cli/tauri.js", "build", "--features", "native-transport",
            "--config", "src-tauri/tauri.native.conf.json", "--bundles", target, "--", "--locked", cwd=DESKTOP)


if __name__ == "__main__":
    main()
