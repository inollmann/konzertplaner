"""Security headers, caching and compression of all answers."""

import gzip
import re
from pathlib import Path

import pytest
from waitress.buffers import ReadOnlyFileBasedBuffer

import auth
import delivery
import main

GZIP = {"Accept-Encoding": "gzip, br"}


def directives(response):
    policy = response.headers["Content-Security-Policy"]
    return {name: values for name, *values in (d.split() for d in policy.split("; "))}


# ── Security headers ──────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "path, status",
    [
        ("/", 200),
        ("/login", 302),
        ("/design-tool", 200),
        ("/static/style.css", 200),
        ("/service-worker.js", 200),
        ("/api/events", 200),
        ("/api/img/x", 404),
        ("/gibt-es-nicht", 404),
    ],
)
def test_security_headers(client, path, status):
    response = client.get(path)
    assert response.status_code == status
    csp = directives(response)
    assert csp["script-src"] == ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"]
    assert csp["object-src"] == ["'none'"]
    assert csp["style-src"] == ["'self'", "'unsafe-inline'"]
    assert csp["font-src"] == ["'self'"]
    for name in ("default-src", "base-uri", "form-action", "frame-ancestors"):
        assert csp[name] == ["'self'"]
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert response.headers["Referrer-Policy"] == "strict-origin-when-cross-origin"
    assert "geolocation=()" in response.headers["Permissions-Policy"]


def test_join_keeps_its_stricter_referrer_policy(accounts):
    page = main.app.test_client().get("/join/x")
    assert page.headers["Referrer-Policy"] == "no-referrer"
    assert directives(page)["frame-ancestors"] == ["'self'"]


def test_embedding_needs_a_login(accounts):
    """Home Assistant shows the app in a frame of another origin."""
    stranger = main.app.test_client()
    for client, path, status in (
        (accounts.admin, "/", 200),
        (accounts.admin, "/api/events", 200),
        (accounts.admin, "/design-tool", 200),
        (stranger, "/", 302),
        (stranger, "/login", 200),
    ):
        response = client.get(path)
        assert response.status_code == status
        csp = directives(response)
        assert "frame-ancestors" not in csp, path
        assert csp["default-src"] == ["'self'"]
    # What makes this safe: pages of other sites get no session in their frame.
    assert "SameSite=Lax" in accounts.admin.get("/api/events").headers["Set-Cookie"]
    # The state is read for every answer.
    main.app.extensions[auth.EXTENSION_KEY].enabled = False
    assert directives(stranger.get("/"))["frame-ancestors"] == ["'self'"]


def test_policy_covers_the_hosts_of_the_frontend():
    """Hosts the frontend loads from directly; links do not count."""
    static = main.BASE_DIR / "static"
    code = "\n".join(
        p.read_text(encoding="utf-8")
        for p in [*static.glob("*.html"), *static.glob("js/*.js")]
        if not p.name.endswith(".test.js")
    )
    loaded = re.findall(
        r"""(?:<iframe src=|embedUrl = .* =>|fetch\(|tileLayer\()\s*["'`](https://[^/"'`]+)""", code
    )
    assert len(loaded) >= 3
    for host in loaded:
        assert host.replace("{s}", "*") in delivery.CONTENT_SECURITY_POLICY, host


def test_pages_load_nothing_from_other_hosts():
    """Fonts, styles and scripts; icons and links in the text do not count."""
    pages = [*main.BASE_DIR.glob("static/*.html"), *main.BASE_DIR.glob("templates/*.html")]
    assert len(pages) == 4
    for page in pages:
        html = page.read_text(encoding="utf-8")
        assert not re.search(r"<(?:link|script)[^>]*https?://", html), page.name
        assert "/fonts.css" in html, page.name


# ── Compression ───────────────────────────────────────────────────────────────


def test_static_files_are_compressed(client):
    plain = client.get("/static/style.css")
    assert "Content-Encoding" not in plain.headers
    for _ in range(2):  # fresh, then from the cache
        packed = client.get("/static/style.css", headers=GZIP)
        assert packed.headers["Content-Encoding"] == "gzip"
        assert packed.content_length == len(packed.data) < len(plain.data) / 3
        assert gzip.decompress(packed.data) == plain.data
    assert "Accept-Encoding" in plain.vary and "Accept-Encoding" in packed.vary
    # The bytes differ, so the common ETag is a weak one.
    assert plain.headers["ETag"] == packed.headers["ETag"]
    assert packed.headers["ETag"].startswith("W/")
    assert packed.headers["Cache-Control"] == "no-cache"


def test_static_files_behind_waitress(client):
    """The production server brings its own class for files, which has a length."""
    environ = {"wsgi.file_wrapper": ReadOnlyFileBasedBuffer}
    plain = (main.BASE_DIR / "static" / "login.css").read_bytes()
    for _ in range(2):
        response = client.get("/static/login.css", headers=GZIP, environ_overrides=environ)
        assert gzip.decompress(response.data) == plain


def test_static_files_are_compressed_once(client, monkeypatch, tmp_path):
    calls = []
    real = gzip.compress
    monkeypatch.setattr(delivery.gzip, "compress", lambda *a, **k: calls.append(1) or real(*a, **k))
    monkeypatch.setattr(delivery, "_files", delivery._FileCache(10**6))
    monkeypatch.setattr(main.app, "static_folder", str(tmp_path))
    file = tmp_path / "x.css"
    file.write_text("a{} " * 1000)
    first = client.get("/static/x.css", headers=GZIP)
    client.get("/static/x.css", headers=GZIP)
    assert len(calls) == 1
    file.write_text("b{}  " * 1000)
    changed = client.get("/static/x.css", headers=GZIP | {"If-None-Match": first.headers["ETag"]})
    assert changed.status_code == 200
    assert gzip.decompress(changed.data) == file.read_bytes()
    assert len(calls) == 2


def test_not_modified(client):
    for path in ("/", "/static/js/main.js", "/service-worker.js"):
        etag = client.get(path, headers=GZIP).headers["ETag"]
        again = client.get(path, headers=GZIP | {"If-None-Match": etag})
        assert (again.status_code, again.data) == (304, b"")
        assert again.headers["ETag"] == etag
        assert "Content-Encoding" not in again.headers
        assert "Accept-Encoding" in again.vary


def test_ranges_and_head_stay_uncompressed(client):
    plain = client.get("/static/style.css").data
    part = client.get("/static/style.css", headers=GZIP | {"Range": "bytes=0-1999"})
    assert (part.status_code, part.data) == (206, plain[:2000])
    assert "Content-Encoding" not in part.headers
    head = client.head("/static/style.css", headers=GZIP)
    assert "Content-Encoding" not in head.headers
    assert head.content_length == len(plain)


def test_what_is_not_compressed(client):
    def encoding(path, accept="gzip"):
        return client.get(path, headers={"Accept-Encoding": accept}).headers.get("Content-Encoding")

    assert encoding("/static/style.css") == "gzip"
    assert encoding("/static/style.css", "*") == "gzip"
    assert encoding("/static/style.css", "gzip;q=0, *") is None
    assert encoding("/static/style.css", "br") is None
    assert encoding("/static/icon-512x512.png") is None
    assert encoding("/api/events") is None  # tiny


def test_json_is_compressed(client):
    for n in range(20):
        client.post("/api/events", json={"artist": [f"Band {n}"], "tour_name": "x" * 100})
    plain = client.get("/api/events")
    packed = client.get("/api/events", headers=GZIP)
    assert packed.headers["Content-Encoding"] == "gzip"
    assert gzip.decompress(packed.data) == plain.data


def test_answers_with_secrets_are_not_compressed(accounts, monkeypatch):
    """BREACH, see `_has_secrets()`."""
    monkeypatch.setattr(delivery, "_MIN_SIZE", 1)
    invite = accounts.admin.post("/api/invites", headers=GZIP)
    link = invite.get_json()["url"]
    stranger = main.app.test_client()
    for response in (
        invite,
        accounts.admin.get("/api/users", headers=GZIP),
        accounts.admin.get("/api/account/sessions", headers=GZIP),
        stranger.get("/login", headers=GZIP),
        stranger.get(link, headers=GZIP),
        stranger.get("/api/auth/status", headers=GZIP),
    ):
        assert "Content-Encoding" not in response.headers, response.request.path
    assert "Content-Encoding" in accounts.admin.get("/api/events", headers=GZIP).headers


def test_file_cache_is_bounded():
    cache = delivery._FileCache(10)
    cache.put(("a", "1"), b"12345")
    cache.put(("b", "1"), b"12345")
    assert cache.get(("a", "1"))
    cache.put(("c", "1"), b"123")
    assert cache.get(("b", "1")) is None
    assert cache.get(("a", "1")) and cache.get(("c", "1"))
    cache.put(("d", "1"), b"x" * 11)  # larger than everything allowed
    assert cache.get(("d", "1")) is None


# ── Caching ───────────────────────────────────────────────────────────────────


def test_libraries_are_cached_forever(client):
    path = "/static/vendor/leaflet-1.9.4/leaflet.css"
    response = client.get(path)
    assert response.headers["Cache-Control"] == "private, max-age=31536000, immutable"
    assert "immutable" not in client.get("/static/vendor/fehlt.js").headers.get("Cache-Control", "")


def test_text_recognition_is_unpacked_by_the_browser(client):
    folder = next((Path(main.app.static_folder) / "vendor").glob("ocr-*"))
    for file in folder.glob("*.gz"):
        response = client.get(f"/static/vendor/{folder.name}/{file.name}")
        assert response.headers["Content-Encoding"] == "gzip", file.name
        assert response.content_length == file.stat().st_size  # not packed again
    for file in folder.glob("*.mjs"):  # browsers insist on it for modules
        response = client.get(f"/static/vendor/{folder.name}/{file.name}")
        assert response.mimetype == "text/javascript"


def test_files_do_not_renew_the_session(accounts):
    file = accounts.admin.get("/static/js/main.js")
    assert "Set-Cookie" not in file.headers and "Cookie" not in file.vary
    page = accounts.admin.get("/api/events")
    assert "Set-Cookie" in page.headers and "Cookie" in page.vary


def test_frontend_version(tmp_path):
    (tmp_path / "js").mkdir()
    for name in ("index.html", "style.css", "js/main.js"):
        (tmp_path / name).write_text("x")
    first = delivery.frontend_version(tmp_path)
    assert delivery.frontend_version(tmp_path) == first
    (tmp_path / "js/main.js").write_text("anders")
    assert delivery.frontend_version(tmp_path) != first
