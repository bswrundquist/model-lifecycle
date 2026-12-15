"""Local transport. An exclusive file claim represents one external job.

A detached supervisor survives API/worker restarts. An ambiguous submit is
observed by request digest, never by starting a second trainer.
"""

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def write(path, body):
    temp = path.with_suffix(".tmp")
    with temp.open("x") as handle:
        json.dump(body, handle, allow_nan=False, separators=(",", ":"))
        handle.flush()
        os.fsync(handle.fileno())
    temp.replace(path)


def supervise():
    folder = Path(sys.argv[1])
    request = json.load(sys.stdin)
    try:
        folder.mkdir(mode=0o700)
    except FileExistsError:
        return
    write(folder / "claim.json", {"hash": request["hash"], "started": time.time()})
    archive = Path(request["archive"]) / "state.json"
    process = subprocess.Popen(
        [sys.executable, request["script"], "train", "-"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    cancelled = False
    data = json.dumps(request["body"]).encode()
    try:
        while True:
            try:
                result, _ = process.communicate(data, timeout=0.35)
                break
            except subprocess.TimeoutExpired:
                data = None
                (folder / "heartbeat").touch()
                if (folder / "cancel").exists() or time.time() >= request["deadline"]:
                    if process.poll() is None:
                        try:
                            os.killpg(process.pid, signal.SIGTERM)
                            cancelled = True
                        except ProcessLookupError:
                            pass
                        try:
                            result, _ = process.communicate(timeout=5)
                        except subprocess.TimeoutExpired:
                            os.killpg(process.pid, signal.SIGKILL)
                            result, _ = process.communicate()
                        break
        try:
            receipt = json.loads(result)
        except (ValueError, UnicodeError):
            receipt = {
                "ok": False,
                "error": "Trainer exited without a verified receipt.",
            }
        succeeded = receipt.get("ok") is True
        if not succeeded and archive.exists():
            succeeded = json.loads(archive.read_bytes()).get("state") == "succeeded"
        state = "succeeded" if succeeded else "cancelled" if cancelled else "failed"
        write(
            folder / "result.json",
            {"hash": request["hash"], "state": state, "receipt": receipt},
        )
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait()


if __name__ == "__main__":
    supervise()
