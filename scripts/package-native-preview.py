"""Collect checked local SDKs and SendShuttle Native installers without publishing anything."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def delivery(path):
    with zipfile.ZipFile(path) as archive:
        info = json.loads(archive.read("DELIVERY.json"))
    if info["format"] != "NativeP2PDelivery/v1" or info["project"] != "NativeP2P":
        raise SystemExit(f"Unexpected delivery: {path}")
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pair", metavar=("SDK", "INSTALLER"), nargs=2, type=Path, action="append", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if git("status", "--porcelain"):
        raise SystemExit("Commit the SendShuttle tree before collecting a preview")
    commit = git("rev-parse", "HEAD")
    source = args.pair[0][0].with_name("native-p2p-source.zip")
    native = delivery(source)["git_revision"]
    pairs = {}
    files = [source]
    for sdk, installer in args.pair:
        info = delivery(sdk)
        target = info["sdk"]["platform"]
        extension = {"windows": ".exe", "linux": ".deb", "macos": ".dmg"}[target.split("-")[0]]
        if info["git_revision"] != native or target in pairs:
            raise SystemExit(f"Mismatched SDK revision or duplicate platform: {target}")
        if not (installer.is_file() and installer.suffix == extension and installer.name.startswith("SendShuttle Native_")):
            raise SystemExit(f"Expected a SendShuttle Native {extension} installer for {target}")
        pairs[target] = {"sdk": sdk.name, "version": info["sdk"]["version"], "installer": installer.name}
        files.extend([sdk, installer])
    if len({p.name for p in files}) != len(files):
        raise SystemExit("Conflicting artifact names")

    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    for path in files:
        shutil.copyfile(path, out / path.name)
        if sha256(path) != sha256(out / path.name):
            raise SystemExit(f"Copy verification failed: {path}")
    git("archive", "--format=zip", "--prefix=SendShuttle/", "-o", str(out / "SendShuttle-source.zip"), commit)
    shutil.copyfile(ROOT / "docs/native-preview.md", out / "README.md")
    info = {"channel": "local-preview", "sendshuttle": commit, "nativeP2P": native, "platforms": pairs}
    (out / "BUILDINFO.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    checksums = "".join(f"{sha256(p)}  {p.name}\n" for p in sorted(out.iterdir()))
    (out / "SHA256SUMS.txt").write_text(checksums, encoding="utf-8", newline="\n")
    print(out)


if __name__ == "__main__":
    main()
