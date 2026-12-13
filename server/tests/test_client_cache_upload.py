"""Client-side cache upload: token, validation, store, serve, Telegram queue."""

import struct

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from server import state
from server.routes import stream as stream_routes


def _box(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload) + 8) + kind + payload


def _fake_m4a(size: int = 60 * 1024) -> bytes:
    ftyp = _box(b"ftyp", b"M4A " + struct.pack(">I", 0) + b"M4A mp42")
    moov = _box(b"moov", b"\x00" * 64)
    mdat_payload = b"\x00" * max(0, size - len(ftyp) - len(moov) - 8)
    return ftyp + moov + _box(b"mdat", mdat_payload)


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(stream_routes, "AUDIO_CACHE_DIR", tmp_path)
    monkeypatch.setattr(
        stream_routes, "find_cached_audio",
        lambda vid: next((p for p in tmp_path.glob(f"{vid}.*") if p.suffix == ".m4a"), None),
    )
    monkeypatch.setattr(stream_routes, "_prune_audio_cache", lambda: None)
    stream_routes._upload_hits.clear()
    state.tg_client = None
    app = FastAPI()
    app.include_router(stream_routes.router)
    return TestClient(app)


def _token(client, vid="l5eim2qD2I8"):
    response = client.get("/stream/cache-token", params={"vidId": vid})
    assert response.status_code == 200
    return response.json()


def test_upload_stores_and_serves(client):
    grant = _token(client)
    assert grant["cached"] is False
    body = _fake_m4a()
    response = client.post(
        "/stream/cache-upload",
        params={"vidId": "l5eim2qD2I8"},
        content=body,
        headers={
            "Content-Type": "audio/mp4",
            "X-Carmen-Upload-Token": grant["grant"],
        },
    )
    assert response.status_code == 200
    assert response.json()["stored"] is True
    # Served from disk cache now, range included.
    served = client.get("/stream", params={"vidId": "l5eim2qD2I8"},
                        headers={"Range": "bytes=0-99"})
    assert served.status_code == 206
    assert served.headers["content-type"].startswith("audio/mp4")
    assert served.content == body[:100]
    # And the token endpoint now reports it cached.
    assert _token(client)["cached"] is True


def test_upload_requires_valid_token(client):
    response = client.post(
        "/stream/cache-upload",
        params={"vidId": "l5eim2qD2I8"},
        content=_fake_m4a(),
        headers={"Content-Type": "audio/mp4", "X-Carmen-Upload-Token": "1.deadbeef"},
    )
    assert response.status_code == 401


def test_upload_rejects_non_mp4_and_oversize(client, monkeypatch):
    grant = _token(client, "abc123XYZ_-")
    bad = client.post(
        "/stream/cache-upload",
        params={"vidId": "abc123XYZ_-"},
        content=b"<html>not audio</html>" * 4000,
        headers={"Content-Type": "audio/mp4", "X-Carmen-Upload-Token": grant["grant"]},
    )
    assert bad.status_code == 422
    monkeypatch.setattr(stream_routes, "_UPLOAD_MAX_BYTES", 1024)
    big = client.post(
        "/stream/cache-upload",
        params={"vidId": "abc123XYZ_-"},
        content=_fake_m4a(),
        headers={"Content-Type": "audio/mp4", "X-Carmen-Upload-Token": grant["grant"]},
    )
    assert big.status_code == 413
