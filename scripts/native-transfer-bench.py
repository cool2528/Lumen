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
    scopes = {side: session for session, side in sessions.items()}
    messages = queue.Queue()
    children = []
    request_id = 0
    last_activity = time.monotonic()
    phase_start, phase_end = {}, {}
    verified = set()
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
        nonlocal last_activity
        while True:
            remaining = args.timeout - (time.monotonic() - last_activity)
            if remaining <= 0:
                raise TimeoutError("No transfer activity before the deadline")
            side, msg = messages.get(timeout=remaining)
            if "exit" in msg:
                raise RuntimeError(f"Host {side} stopped")
            if "ack" in msg:
                if msg.get("error"):
                    raise RuntimeError(msg["error"])
                continue
            event = msg["event"]
            session = event["session"]
            if session not in sessions:
                continue
            kind = event["kind"]
            if kind == "signal":
                send(0 if side else sessions[session], session, "signal", data=event["data"])
            elif kind in ("failed", "error"):
                raise RuntimeError((side, args.engine, kind, event.get("reason")))
            else:
                if kind in ("state", "pair", "prepared", "progress", "phase", "incoming", "sent", "received"):
                    last_activity = time.monotonic()
                if kind == "phase":
                    stage = event["stage"]
                    if not 0 <= event["bytes"] <= event["total"] <= metadata["size"]:
                        raise RuntimeError("Invalid verification progress")
                    phase_start.setdefault(stage, last_activity)
                    if stage in ("resuming", "verifying") and event["bytes"] == event["total"]:
                        phase_end[stage] = last_activity
                        if stage == "verifying":
                            verified.add(session)
                if kind == "prepared" and not event["reused"]:
                    phase_end["preparing"] = last_activity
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

        def begin():
            start = time.monotonic()
            for session, receiver in sessions.items():
                for side in (receiver, 0):
                    send(side, session, "open", offer=not side, scope=scopes[receiver], engine=args.engine)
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
            return start, connected, attempts

        if args.interrupt_mib:
            begin()
            while True:
                side, session, event = next_event()
                if event["kind"] in ("sent", "received"):
                    raise RuntimeError("Transfer completed before interruption")
                if side == 1 and event["kind"] == "progress" and event["bytes"] >= args.interrupt_mib * MIB:
                    for endpoint in (1, 0):
                        send(endpoint, session, "close")
                    sessions = {secrets.token_hex(8): 1}
                    break
        start, connected, attempts = begin()
        sent, received, windows = set(), {}, []
        offset = 0
        resumed = None
        first = None
        reused = 0
        while len(sent) < args.receivers or len(received) < args.receivers:
            side, session, event = next_event()
            kind = event["kind"]
            if kind == "incoming":
                offset = event["offset"]
                resumed = time.monotonic()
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
                if args.engine == "quic" and session not in verified:
                    raise RuntimeError("Received a file before final verification")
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
        if args.engine == "quic":
            stages = ["preparing", "verifying"] + (["resuming"] if args.interrupt_mib else [])
            result["phaseMs"] = {stage: round((phase_end[stage] - phase_start[stage]) * 1000)
                                 for stage in stages}
            if reused != (args.receivers if args.interrupt_mib else args.receivers - 1):
                raise RuntimeError("Expected one shared file manifest")
        if args.interrupt_mib:
            if resumed is None or not args.interrupt_mib * MIB <= offset < metadata["size"]:
                raise RuntimeError("Missing or incorrect resume offset")
            result["resumeOffset"] = offset
            result["resumeCheckMs"] = round((resumed - connected) * 1000)
            result["remainingMiBps"] = round((args.mib - offset / MIB) / (finished - connected), 2)
            del result["aggregateMiBps"]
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
    parser.add_argument("--interrupt-mib", type=int, default=0,
                        help="Disconnect after this many verified MiB and resume with the same source")
    parser.add_argument("--timeout", type=int, default=360)
    args = parser.parse_args()
    if args.mib <= 0 or args.timeout <= 0:
        parser.error("Use positive sizes and timeouts")
    if args.interrupt_mib and (args.receivers != 1 or not 0 < args.interrupt_mib < args.mib):
        parser.error("Interruption requires one receiver and a position within the file")
    args.peer = args.peer.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="lumen-transport-") as temp:
        transfer(args, Path(temp))
