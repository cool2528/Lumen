"""Run real Rust/SDK peers with loopback-only signaling, files and independent SHA-256 verification."""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import queue
import secrets
import shutil
import subprocess
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
MIB = 1024 * 1024
DEFAULT = ROOT / "apps/desktop/native-transport/target/release/examples" / (
    "room_peer.exe" if os.name == "nt" else "room_peer")


def peak_mib(process):
    if os.name == "nt":
        class Memory(ctypes.Structure):
            _fields_ = [("cb", ctypes.c_uint32), ("faults", ctypes.c_uint32),
                        ("peak", ctypes.c_size_t), ("other", ctypes.c_size_t * 7)]
        m = Memory()
        m.cb = ctypes.sizeof(m)
        if not ctypes.windll.psapi.GetProcessMemoryInfo(ctypes.c_void_p(int(process._handle)),
                                                       ctypes.byref(m), m.cb):
            raise ctypes.WinError()
        return round(m.peak / MIB, 1)
    status = Path(f"/proc/{process.pid}/status")
    if status.exists():
        for line in status.read_text().splitlines():
            if line.startswith("VmHWM:"):
                return round(int(line.split()[1]) / 1024, 1)
    return None


def fixture(path, size):
    # A different block index makes reordering, gaps and duplication detectable.
    digest = hashlib.sha256()
    block = bytearray(os.urandom(MIB))
    with path.open("xb") as dest:
        for i in range(size):
            block[:8] = i.to_bytes(8, "little")
            digest.update(block)
            dest.write(block)
    return digest.digest()


def transfer(args, root):
    if shutil.disk_usage(root).free < (args.receivers + 1) * args.mib * MIB + 128 * MIB:
        raise RuntimeError("Not enough temporary disk space")
    source = root / "source.bin"
    expected = fixture(source, args.mib)
    sessions = {secrets.token_hex(8): i for i in range(1, args.receivers + 1)}
    messages = queue.Queue()
    children = []
    request_id = 0
    metadata = dict(id="benchfile001", name="bench.bin", size=args.mib * MIB, mime="application/octet-stream")

    def reader(side, child):
        for line in child.stdout:
            messages.put((side, json.loads(line)))
        messages.put((side, {"exit": True}))

    def send(side, session, op, **fields):
        nonlocal request_id
        request_id += 1
        msg = dict(request=request_id, action=dict(session=session, op=op, **fields))
        children[side].stdin.write(json.dumps(msg) + "\n")
        children[side].stdin.flush()

    def next_event():
        while True:
            side, msg = messages.get(timeout=args.timeout)
            if "exit" in msg:
                raise RuntimeError(f"Host {side} stopped")
            if "ack" in msg:
                if msg.get("error"):
                    raise RuntimeError(msg["error"])
                continue
            event = msg["event"]
            session = event["session"]
            kind = event["kind"]
            if kind == "signal":
                send(0 if side else sessions[session], session, "signal", data=event["data"])
            elif kind in ("failed", "error"):
                raise RuntimeError((side, args.engine, kind, event.get("reason")))
            else:
                return side, session, event

    try:
        for side in range(args.receivers + 1):
            folder = root / str(side)
            folder.mkdir()
            env = dict(os.environ, LUMEN_TEST_BIND=args.bind)
            env.pop("LUMEN_TEST_STUN", None)
            command = [str(args.peer), str(folder)] + ([] if side else [str(source)])
            child = subprocess.Popen(command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True, encoding="utf-8", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            children.append(child)
            info = json.loads(child.stdout.readline())
            if not side:
                token = info["files"][0]["token"]
            threading.Thread(target=reader, args=(side, child), daemon=True).start()

        start = time.monotonic()
        for session, receiver in sessions.items():
            for side in (receiver, 0):
                send(side, session, "open", offer=not side, scope=session, engine=args.engine)
        codes, opened = {}, set()
        while len(opened) < 2 * args.receivers:
            side, session, event = next_event()
            if event["kind"] == "pair":
                pair = codes.setdefault(session, {})
                pair[side] = event["sas"]
                if len(pair) == 2:
                    if len(set(pair.values())) != 1 or len(pair[0]) != 6:
                        raise RuntimeError("Identity code mismatch")
                    for participant in pair:
                        send(participant, session, "confirm", accept=True)
            if event["kind"] == "state" and event["state"] == "open":
                opened.add((side, session))

        connected = time.monotonic()
        attempts = {session: secrets.token_hex(8) for session in sessions}
        for session in sessions:
            send(0, session, "send", meta=metadata, token=token, attempt=attempts[session])
        sent, received, windows = set(), {}, []
        first = None
        reused = 0
        while len(sent) < args.receivers or len(received) < args.receivers:
            side, session, event = next_event()
            kind = event["kind"]
            if kind == "progress" and event["bytes"] and first is None:
                first = time.monotonic()
            if kind == "window":
                windows.append(event["bytes"])
            if kind == "prepared" and event["reused"]:
                reused += 1
            if kind == "sent":
                if side or event["attempt"] != attempts[session] or session in sent:
                    raise RuntimeError("Invalid or duplicate sender confirmation")
                sent.add(session)
            if kind == "received":
                if side != sessions[session] or session in received:
                    raise RuntimeError("Invalid or duplicate delivery")
                received[session] = root / str(side) / ("ready-" + event["token"])
        finished = time.monotonic()
        peak = [peak_mib(child) for child in children]
        for path in received.values():
            with path.open("rb") as data:
                if path.stat().st_size != metadata["size"] or hashlib.file_digest(data, "sha256").digest() != expected:
                    raise RuntimeError("Payload mismatch")
        result = dict(engine=args.engine, mib=args.mib, receivers=args.receivers, family=6 if ":" in args.bind else 4,
                      connectMs=round((connected - start) * 1000), firstMs=round(((first or finished) - connected) * 1000),
                      seconds=round(finished - connected, 3),
                      aggregateMiBps=round(args.mib * args.receivers / (finished - connected), 2),
                      peakRssMiB=peak, reused=reused, sha256Verified=len(received))
        if windows:
            result["windowKiB"] = [min(windows) // 1024, max(windows) // 1024]
        print(json.dumps(result), flush=True)
    finally:
        for child in children:
            child.stdin.close()
        for child in children:
            try:
                child.wait(timeout=15)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        if any(child.returncode for child in children):
            raise RuntimeError("Native test process did not exit cleanly")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--peer", type=Path, default=DEFAULT)
    parser.add_argument("--engine", choices=("rtc", "quic"), required=True)
    parser.add_argument("--bind", choices=("127.0.0.1", "::1"), default="127.0.0.1")
    parser.add_argument("--mib", type=int, default=64)
    parser.add_argument("--receivers", type=int, choices=range(1, 5), default=1)
    parser.add_argument("--timeout", type=int, default=180)
    args = parser.parse_args()
    if args.mib <= 0 or args.timeout <= 0:
        parser.error("Use positive sizes and timeouts")
    args.peer = args.peer.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="lumen-transport-") as temp:
        transfer(args, Path(temp))
