import gzip
import hashlib
from pathlib import Path

import pytest
from botocore.exceptions import ConnectionClosedError

from berg_pipeline import resources
from berg_pipeline.resources import R2Resource


def _r2():
    return R2Resource(
        account_id="account",
        bucket="bucket",
        access_key_id="key",
        secret_access_key="secret",
    )


def test_single_part_object_matches_content_not_only_size(tmp_path):
    path = tmp_path / "day.parquet"
    path.write_bytes(b"correct")
    r2 = _r2()

    good = {"size": 7, "etag": f'"{hashlib.md5(b"correct").hexdigest()}"'}  # noqa: S324
    same_size_wrong = {"size": 7, "etag": hashlib.md5(b"corrupt").hexdigest()}  # noqa: S324

    assert r2.object_matches(path, "legs/day.parquet", good)
    assert not r2.object_matches(path, "legs/day.parquet", same_size_wrong)


def test_multipart_object_matches_sha256_metadata(tmp_path):
    path = tmp_path / "routes.pmtiles"
    path.write_bytes(b"route bytes")

    class Client:
        def __init__(self, checksum):
            self.checksum = checksum

        def head_object(self, **kwargs):
            assert kwargs == {"Bucket": "bucket", "Key": "static/routes.pmtiles"}
            return {"Metadata": {"berg-sha256": self.checksum}}

    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    remote = {"size": path.stat().st_size, "etag": '"multipart-2"'}
    r2 = _r2()

    assert r2.object_matches(path, "static/routes.pmtiles", remote, client=Client(digest))
    assert not r2.object_matches(path, "static/routes.pmtiles", remote, client=Client("0" * 64))


class UploadClient:
    """Records one upload: the bytes sent, where to, and with which headers."""

    def upload_file(self, path, bucket, key, ExtraArgs):  # noqa: N803
        self.body = Path(path).read_bytes()
        self.target = (bucket, key)
        self.headers = ExtraArgs


def test_upload_gzips_json_and_records_the_stored_sha256(tmp_path):
    path = tmp_path / "stations.json"
    path.write_bytes(b"{}")

    client = UploadClient()
    _r2().upload(path, "static/stations.json", client=client)

    assert client.target == ("bucket", "static/stations.json")
    assert gzip.decompress(client.body) == b"{}"
    # The checksum is of the stored bytes: object_matches compares it with what R2 holds.
    assert client.headers == {
        "Metadata": {"berg-sha256": hashlib.sha256(client.body).hexdigest()},
        "ContentType": "application/json",
        "ContentEncoding": "gzip",
    }


def test_upload_leaves_parquet_uncompressed(tmp_path):
    path = tmp_path / "day.parquet"
    path.write_bytes(b"PAR1")

    client = UploadClient()
    _r2().upload(path, "legs/2026/01/01.parquet", client=client)

    assert client.body == b"PAR1"
    assert client.headers == {"Metadata": {"berg-sha256": hashlib.sha256(b"PAR1").hexdigest()}}


def test_upload_can_set_web_asset_headers(tmp_path):
    path = tmp_path / "duckdb.wasm"
    path.write_bytes(b"wasm")

    client = UploadClient()
    _r2().upload(
        path,
        "static/duckdb.wasm",
        client=client,
        content_type="application/wasm",
        cache_control="public, max-age=31536000, immutable",
    )

    assert gzip.decompress(client.body) == b"wasm"
    assert client.headers == {
        "Metadata": {"berg-sha256": hashlib.sha256(client.body).hexdigest()},
        "ContentType": "application/wasm",
        "CacheControl": "public, max-age=31536000, immutable",
        "ContentEncoding": "gzip",
    }


def test_upload_retries_transient_connection_failure(tmp_path, monkeypatch):
    path = tmp_path / "stations.json"
    path.write_bytes(b"{}")

    class Client:
        calls = 0

        def upload_file(self, *_args, **_kwargs):
            self.calls += 1
            if self.calls < 3:
                raise ConnectionClosedError(endpoint_url="https://r2.example")

    delays = []
    monkeypatch.setattr(resources.time, "sleep", delays.append)
    client = Client()

    _r2().upload(path, "static/stations.json", client=client)

    assert client.calls == 3
    assert delays == [1, 2]


def test_upload_does_not_retry_nontransient_failure(tmp_path, monkeypatch):
    path = tmp_path / "stations.json"
    path.write_bytes(b"{}")

    class Client:
        calls = 0

        def upload_file(self, *_args, **_kwargs):
            self.calls += 1
            raise ValueError("bad request")

    monkeypatch.setattr(resources.time, "sleep", lambda _delay: pytest.fail("must not retry"))
    client = Client()

    with pytest.raises(ValueError, match="bad request"):
        _r2().upload(path, "static/stations.json", client=client)

    assert client.calls == 1
