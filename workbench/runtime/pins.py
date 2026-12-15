"""Storage boundary for the Healthpipe adapter. No generic URL or signed-link access."""

from __future__ import annotations

import hashlib
import json
import os
import re
from functools import lru_cache
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit


class ContractError(ValueError):
    """A safe, actionable error for the coordinator."""


def require(condition: object, message: str) -> None:
    if not condition:
        raise ContractError(message)


def slug(name: str, value: str) -> str:
    require(
        isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}", value),
        f"{name} must be a path-safe identifier (1–63 alphanumeric, hyphen or underscore).",
    )
    return value


def encode(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True
    ).encode()


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def digest(value: object) -> str:
    return sha(encode(value))


def cloud(uri: str) -> bool:
    return uri.startswith("gs://")


def generation(uri: str) -> str:
    return urlsplit(uri).fragment


def safe_path(root: Path, uri: str, *, pinned=False, destination=False) -> str:
    require(isinstance(uri, str) and uri and not any(ord(c) < 32 for c in uri), "Invalid storage location.")
    parts = urlsplit(uri)
    require(
        not parts.query and not parts.username and not parts.password,
        "Credentials and queries are forbidden.",
    )
    require(not any(v in {".", ".."} for v in parts.path.split("/")), "Relative traversal is forbidden.")
    if cloud(uri):
        require(re.fullmatch(r"[a-z0-9][a-z0-9_.-]{1,221}", parts.netloc), "Invalid GCS bucket.")
        require(
            not parts.fragment or (not destination and re.fullmatch("[1-9][0-9]*", parts.fragment)),
            "Expected a decimal GCS generation.",
        )
        require(not pinned or parts.fragment, "An approved GCS reference requires #generation.")
        require(
            destination or (parts.path.strip("/") and not parts.path.endswith("/")), "Expected a GCS object."
        )
        require(
            "//" not in parts.path and "\\" not in parts.path and "?" not in uri, "Ambiguous object path."
        )
    else:
        path = Path(uri)
        require(
            not parts.scheme and not parts.netloc and not parts.fragment and path.is_absolute(),
            "Use an absolute path under this workspace or a gs:// reference.",
        )
        require(
            path.resolve().is_relative_to(root) and str(path.resolve()) == uri.rstrip("/"),
            "Local reference escapes the workspace or traverses an alias.",
        )
    return uri


@lru_cache(maxsize=1)
def _client():
    from google.cloud.storage import Client

    # Each worker process serves a single request with one scoped identity.
    return Client()


def _blob(uri: str):
    ref = urlsplit(uri)
    pin = int(ref.fragment) if ref.fragment else None
    return _client().bucket(ref.netloc).blob(ref.path.lstrip("/"), generation=pin)


def read(
    root: Path, uri: str, expected: str | None = None, *, limit: int = 8 << 20, metadata: dict | None = None
) -> tuple[bytes, str]:
    """Resolve one generation before the first byte; check every subsequent read."""
    safe_path(root, uri)
    if cloud(uri):
        blob = _blob(uri)
        blob.reload()
        require(0 <= blob.size <= limit, "Object exceeds the authorized byte limit.")
        pin = str(blob.generation)
        if metadata is not None and blob.content_type:
            metadata["contentType"] = blob.content_type.split(";", 1)[0].strip().lower()
        # A metadata mediaLink can point outside the selected API endpoint. Use
        # a fresh generation-addressed object from this client's own bucket.
        pinned = blob.bucket.blob(blob.name, generation=int(pin))
        data = pinned.download_as_bytes(if_generation_match=int(pin))
    else:
        path = Path(uri)
        require(path.is_file(), "Registered file is missing. Restore the pinned object before retrying.")
        require(path.stat().st_size <= limit, "File exceeds the authorized byte limit.")
        data = path.read_bytes()
        pin = sha(data)
    require(len(data) <= limit, "Object exceeds the authorized byte limit.")
    require(expected is None or sha(data) == expected, "Pinned SHA-256 mismatch. Restore the approved bytes.")
    return data, pin


def publish(root: Path, uri: str, data: bytes, mime="application/json") -> str:
    """Create only. An ambiguous or duplicate write can recover the identical object."""
    safe_path(root, uri, destination=True)
    if cloud(uri):
        from google.api_core.exceptions import PreconditionFailed

        blob = _blob(uri)
        try:
            blob.upload_from_string(data, content_type=mime, if_generation_match=0)
        except PreconditionFailed:
            _, pin = read(root, uri, sha(data), limit=len(data))
        else:
            pin = str(blob.generation)
        return f"{uri}#{pin}"
    path = Path(uri)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, prefix=".staged-") as temp:
        temp.write(data)
        temp.flush()
        os.fsync(temp.fileno())
        try:
            os.link(temp.name, path)
        except FileExistsError:
            require(
                path.is_file() and path.read_bytes() == data,
                "Reserved path contains different bytes. Recover the original or create a new version.",
            )
    return uri
