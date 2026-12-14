"""Tests for consolidated shared OpenCode HTTP client (`amaryl/opencode_client.py`)."""

from __future__ import annotations

import base64
import json
import os
import threading
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from amaryl import opencode_client
from amaryl.config import BoardConfig


def test_normalize_loopback_and_safe_origin_ssrf_boundaries() -> None:
    assert opencode_client.normalize_loopback_origin("http://127.0.0.1:4096/") == "http://127.0.0.1:4096"
    assert opencode_client.normalize_loopback_origin("http://localhost:4096") == "http://localhost:4096"
    assert opencode_client.normalize_loopback_origin("http://[::1]:4096") == "http://[::1]:4096"
    assert opencode_client.normalize_loopback_origin("http://127.0.0.1:4096", require_port=True) == "http://127.0.0.1:4096"
    assert opencode_client.normalize_loopback_origin("http://localhost", require_port=True) is None
    assert opencode_client.normalize_loopback_origin("desktop-ssh") is None
    assert opencode_client.normalize_loopback_origin("http://192.0.2.50:4096") is None
    assert opencode_client.normalize_loopback_origin("https://127.0.0.1:4096") is None
    assert opencode_client.normalize_loopback_origin("http://user:pw@127.0.0.1:4096") is None
    assert opencode_client.normalize_loopback_origin("http://127.0.0.1:4096/extra") is None
    assert opencode_client.normalize_loopback_origin("http://127.0.0.1:notaport") is None

    assert opencode_client.normalize_safe_origin("https://board.example.com:8446/") == "https://board.example.com:8446"
    assert opencode_client.normalize_safe_origin("http://board.example.com:8446/") is None
    assert opencode_client.normalize_safe_origin("file:///etc/passwd") is None
    assert opencode_client.loopback_opencode_base(BoardConfig(web_session_server="http://localhost:4111/")) == "http://localhost:4111"


def test_basic_auth_header_caches_by_mtime_and_invalidates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    opencode_client.clear_password_cache()
    pw = tmp_path / "opencode.pw"
    assert opencode_client.basic_auth_header(None) is None
    assert opencode_client.basic_auth_header(pw) is None

    pw.write_text("alpha-secret\n", encoding="utf-8")
    reads = 0
    orig_read_text = Path.read_text

    def counting_read_text(self: Path, *args, **kwargs):
        nonlocal reads
        if self == pw:
            reads += 1
        return orig_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", counting_read_text)

    h1 = opencode_client.basic_auth_header(pw)
    h2 = opencode_client.basic_auth_header(pw)
    assert h1 == "Basic " + base64.b64encode(b"opencode:alpha-secret").decode()
    assert h1 == h2
    assert reads == 1

    # Updating contents + size invalidates mtime+size cache cleanly
    pw.write_text("bravo-secret-updated\n", encoding="utf-8")
    h3 = opencode_client.basic_auth_header(pw)
    assert h3 == "Basic " + base64.b64encode(b"opencode:bravo-secret-updated").decode()
    assert reads == 2

    pw.write_text("   \n", encoding="utf-8")
    assert opencode_client.basic_auth_header(pw) is None

    pw.unlink()
    assert opencode_client.basic_auth_header(pw) is None


def test_ttl_cache_expiry_eviction_and_thread_safety() -> None:
    now = [100.0]
    cache: opencode_client.TtlCache[str, int] = opencode_client.TtlCache(
        ttl_seconds=10.0,
        max_entries=3,
        now_fn=lambda: now[0],
    )
    cache.set("k1", 1)
    cache.set("k2", 2)
    cache.set("k3", 3)
    assert len(cache) == 3
    cache.set("k4", 4)
    assert len(cache) == 3
    assert cache.get("k1") == (False, None)
    assert cache.get("k4") == (True, 4)

    now[0] = 111.0
    assert cache.get("k4") == (False, None)
    assert len(cache) == 0

    # Concurrent multi-threaded churn should never raise or exceed max_entries
    errors: list[Exception] = []

    def worker(tid: int) -> None:
        try:
            for i in range(60):
                cache.set(f"key-{tid}-{i}", i, ttl=5.0, max_entries=8)
                cache.get(f"key-{tid}-{i}")
        except Exception as exc:  # pragma: no cover - test assertion
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(n,)) for n in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert len(cache) <= 8


def test_probe_answers_and_probe_info_behavior(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pw = tmp_path / "pw"
    pw.write_text("pw123", encoding="utf-8")

    # 401 HTTPError counts as answering on loopback
    def raise_401(url: str, timeout: float = 3.0):
        raise urllib.error.HTTPError(url, 401, "Unauthorized", None, None)  # type: ignore[arg-type]

    monkeypatch.setattr(urllib.request, "urlopen", raise_401)
    assert opencode_client.probe_answers("http://127.0.0.1:4096") is True
    assert opencode_client.probe_answers("http://192.0.2.50:4096") is False

    seen_headers: list[tuple[str, str | None]] = []

    class _FakeResp:
        def __init__(self, body: bytes) -> None:
            self._body = body

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def read(self) -> bytes:
            return self._body

    def ok_open(req, timeout: float = 2.5):
        seen_headers.append((req.full_url, req.get_header("Authorization")))
        return _FakeResp(json.dumps({"version": "2.6.1"}).encode("utf-8"))

    monkeypatch.setattr(urllib.request, "urlopen", ok_open)
    assert opencode_client.probe_info("http://192.0.2.50:4096", password_file=pw) == {
        "reachable": False,
        "version": "",
    }
    assert seen_headers == []

    info = opencode_client.probe_info("https://opencode.example.com:8446/", password_file=pw)
    assert info == {"reachable": True, "version": "2.6.1"}
    assert seen_headers == [
        (
            "https://opencode.example.com:8446/api/info",
            "Basic " + base64.b64encode(b"opencode:pw123").decode(),
        )
    ]


def test_validate_password_file_security_and_per_vm_mtime_caching(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    opencode_client.clear_password_cache()

    pw_dir = tmp_path / "worker-passwords"
    pw_dir.mkdir()
    pw_vm1 = pw_dir / "worker-1"
    pw_vm1.write_text("vm1-secret\n", encoding="utf-8")
    pw_vm1.chmod(0o600)

    assert opencode_client.validate_password_file(None) is None
    assert opencode_client.validate_password_file("") is None
    assert opencode_client.validate_password_file("relative/worker-1") is None
    assert opencode_client.validate_password_file(str(pw_dir / ".." / "worker-passwords" / "worker-1")) is None
    assert opencode_client.validate_password_file(pw_dir) is None
    assert opencode_client.validate_password_file(pw_dir / "missing") is None
    assert opencode_client.validate_password_file(pw_vm1) == pw_vm1

    # Reject symlink file AND symlinked parent directory (symlink escape)
    sym_file = pw_dir / "sym-worker"
    sym_file.symlink_to(pw_vm1)
    assert opencode_client.validate_password_file(sym_file) is None

    sym_dir = tmp_path / "sym-dir"
    sym_dir.symlink_to(pw_dir, target_is_directory=True)
    assert opencode_client.validate_password_file(sym_dir / "worker-1") is None

    if os.geteuid() != 0:
        unreadable = pw_dir / "unreadable"
        unreadable.write_text("secret", encoding="utf-8")
        unreadable.chmod(0o000)
        try:
            assert opencode_client.validate_password_file(unreadable) is None
        finally:
            unreadable.chmod(0o600)

    # mtime caching isolates per-VM password files independently
    pw_vm2 = pw_dir / "worker-2"
    pw_vm2.write_text("vm2-secret\n", encoding="utf-8")
    pw_vm2.chmod(0o600)

    reads: dict[Path, int] = {}
    orig_read_text = Path.read_text

    def counting_read(self: Path, *args, **kwargs):
        reads[self] = reads.get(self, 0) + 1
        return orig_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", counting_read)

    h1 = opencode_client.basic_auth_header(pw_vm1)
    h1_again = opencode_client.basic_auth_header(pw_vm1)
    h2 = opencode_client.basic_auth_header(pw_vm2)
    assert h1 == "Basic " + base64.b64encode(b"opencode:vm1-secret").decode()
    assert h1 == h1_again
    assert h2 == "Basic " + base64.b64encode(b"opencode:vm2-secret").decode()
    assert reads[pw_vm1] == 1
    assert reads[pw_vm2] == 1
