"""Immutable GCS objects and generation-pinned reads for the Parquet demo."""

import hashlib
import json
from dataclasses import dataclass
from typing import Any, TypedDict

from google.api_core.exceptions import PreconditionFailed
from google.auth.credentials import Credentials
from google.cloud import storage


class ObjectPin(TypedDict):
    uri: str
    generation: str
    sha256: str


class Ref(ObjectPin):
    created_at: str


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def document(value: Any) -> bytes:
    return (
        json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n"
    ).encode()


@dataclass
class GcsStore:
    bucket: storage.Bucket
    prefix: str

    @classmethod
    def open(
        cls, root: str, project: str, *, credentials: Credentials | None = None
    ) -> "GcsStore":
        if not root.startswith("gs://"):
            raise ValueError("Use a gs://bucket/dedicated-prefix root.")
        bucket, _, prefix = root[5:].strip("/").partition("/")
        if not prefix or ".." in prefix.split("/"):
            raise ValueError("Supply a dedicated object prefix.")
        return cls(
            storage.Client(project=project, credentials=credentials).bucket(bucket),
            prefix,
        )

    @property
    def root(self) -> str:
        return f"gs://{self.bucket.name}/{self.prefix}"

    def get(self, ref: ObjectPin) -> bytes:
        if not ref["uri"].startswith(self.root + "/"):
            raise ValueError("This object belongs to a different dataset root.")
        path = ref["uri"][len(f"gs://{self.bucket.name}/") :]
        generation = int(ref["generation"])
        data = self.bucket.blob(path, generation=generation).download_as_bytes(
            if_generation_match=generation, timeout=45
        )
        if sha(data) != ref["sha256"]:
            raise ValueError(
                f"Checksum mismatch for {ref['uri']} generation {generation}."
            )
        return data

    def put(self, name: str, data: bytes) -> Ref:
        blob = self.bucket.blob(f"{self.prefix}/{name}")
        try:
            blob.upload_from_string(
                data,
                if_generation_match=0,
                timeout=45,
                content_type="application/json"
                if name.endswith(".json")
                else "application/octet-stream",
            )
        except PreconditionFailed:
            blob.reload()
        created = blob.time_created
        if created is None or blob.generation is None:
            raise ValueError(
                f"GCS did not return a generation and creation time for {blob.name}"
            )
        ref = Ref(
            uri=f"{self.root}/{name}",
            generation=str(blob.generation),
            sha256=sha(data),
            created_at=created.isoformat(),
        )
        # Also checks retries and concurrent writers that encountered an existing name.
        self.get(ref)
        return ref
