"""Tests for the login, sessions and access check (`auth.py`)."""

import re
import shutil
import struct
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

import pytest
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session

import auth
import db
import main
from models import AppSecretRow

PASSWORD = "geheim-äöü-123"
YEAR = 365 * 24 * 3600


@pytest.fixture
def secured(test_engine):
    auth.configure_auth(main.app, PASSWORD)
    return main.app


@pytest.fixture
def anon(secured):
    return secured.test_client()


@pytest.fixture
def clock(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(auth, "_now", lambda: now[0])
    return now


def do_login(client, password=PASSWORD, next_url="/", ip=None, username="admin", **kwargs):
    headers = kwargs.pop("headers", {})
    if ip:
        headers = {**headers, "X-Forwarded-For": ip}
    return client.post(
        "/login",
        data={"username": username, "password": password, "next": next_url},
        headers=headers,
        **kwargs,
    )


@pytest.fixture
def user(anon):
    assert do_login(anon).status_code == 303
    return anon


def cookie_header(response):
    return next(
        (c for c in response.headers.getlist("Set-Cookie") if c.startswith("kp_session=")), ""
    )


# ── Access control ────────────────────────────────────────────────────────────


def _protected_requests():
    for rule in main.app.url_map.iter_rules():
        if rule.endpoint in auth.PUBLIC_ENDPOINTS:
            continue
        url = re.sub(r"<[^>]+>", "x", rule.rule)
        for method in sorted(rule.methods):
            yield method, url


def test_every_non_public_route_refuses_anonymous(anon):
    checked = 0
    for method, url in _protected_requests():
        response = anon.open(url, method=method)
        if method in ("GET", "HEAD") and not url.startswith(("/api/", "/static/")):
            assert response.status_code == 302, (method, url)
            assert urlsplit(response.location).path == "/login", (method, url)
        else:
            assert response.status_code == 401, (method, url)
            assert response.headers["X-KP-Auth"] == "required", (method, url)
        checked += 1
    assert checked > 50


def test_public_endpoints_are_exactly_the_expected_ones():
    assert auth.PUBLIC_ENDPOINTS == {
        "login",
        "join",
        "auth_status",
        "service_worker",
        "homeassistant",
        "calendar_feed",
    }
    endpoints = {rule.endpoint for rule in main.app.url_map.iter_rules()}
    assert auth.PUBLIC_ENDPOINTS <= endpoints


@pytest.mark.parametrize(
    "path",
    [
        "/static/js/main.js",
        "/static/index.html",
        "/static/posters/x.png",
        "/static/js/../js/main.js",
        "/static/does-not-exist",
        "/api/img/x",
        "/api/does-not-exist",
    ],
)
def test_static_and_api_return_401_json(anon, path):
    response = anon.get(path)
    assert response.status_code == 401
    assert response.get_json() == {"error": "Nicht angemeldet"}
    assert response.headers["X-KP-Auth"] == "required"


@pytest.mark.parametrize(
    "path",
    [
        "/service-worker.js",
        "/static/manifest.json",
        "/static/style.css",
        "/static/favicon.ico",
        "/static/icon-32x32.png",
        "/static/icon-180x180.png",
        "/static/icon-192x192.png",
        "/static/icon-512x512.png",
        "/static/badge-96x96.png",
        "/api/auth/status",
        "/login",
    ],
)
def test_public_paths(anon, path):
    assert anon.get(path).status_code == 200


@pytest.mark.parametrize("page", ["/login", "/join/x"])
def test_everything_the_login_pages_load_is_public_and_local(anon, page):
    html = anon.get(page).get_data(as_text=True)
    links = re.findall(r'<(?:link|script)[^>]* (?:href|src)="([^"]+)"', html)
    fonts = next(link for link in links if link.endswith("/fonts.css"))
    css = anon.get(fonts).get_data(as_text=True)
    files = [fonts.replace("fonts.css", name) for name in re.findall(r"url\(([^)]+)\)", css)]
    assert len(files) == 4
    for path in links + files:
        assert path.startswith("/static/")
        assert anon.get(path).status_code == 200, path


def test_manifest_icons_are_public_and_have_the_stated_size(anon):
    icons = anon.get("/static/manifest.json").get_json()["icons"]
    assert {icon["purpose"] for icon in icons} == {"any", "maskable"}
    for icon in icons:
        response = anon.get(icon["src"])
        assert (response.status_code, response.mimetype) == (200, icon["type"]), icon["src"]
        width, height = struct.unpack(">II", response.data[16:24])  # PNG header
        assert f"{width}x{height}" == icon["sizes"]


def test_pages_redirect_with_next(anon):
    response = anon.get("/invite/a/b?x=1&y=2")
    assert response.status_code == 302
    assert parse_qs(urlsplit(response.location).query) == {"next": ["/invite/a/b?x=1&y=2"]}


def test_unknown_page_and_wrong_method_are_refused(anon):
    assert anon.get("/gibt-es-nicht").status_code == 302
    assert anon.post("/gibt-es-nicht").status_code == 401
    assert anon.delete("/login").status_code == 401


def test_logged_in_user_has_access(user):
    for path in ("/", "/api/events", "/static/js/main.js"):
        assert user.get(path).status_code == 200
    assert user.get("/gibt-es-nicht").status_code == 404


# ── Login ─────────────────────────────────────────────────────────────────────


def test_login_page(anon):
    response = anon.get("/login?next=/design-tool")
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert "/design-tool" in response.text
    assert "Benutzername oder Passwort falsch" not in response.text


def test_login_success_redirects_to_next(anon):
    response = do_login(anon, next_url="/design-tool?a=1")
    assert response.status_code == 303
    assert response.location == "/design-tool?a=1"
    assert response.headers["Cache-Control"] == "no-store"


@pytest.mark.parametrize("password", ["", "falsch", PASSWORD + "x", PASSWORD.upper()])
def test_wrong_password(anon, password):
    response = do_login(anon, password)
    assert response.status_code == 401
    assert "Benutzername oder Passwort falsch" in response.text
    assert response.headers["Cache-Control"] == "no-store"
    assert not cookie_header(response)
    assert anon.get("/api/events").status_code == 401


def test_password_in_query_string_is_ignored(anon):
    assert (
        anon.post("/login", query_string={"username": "admin", "password": PASSWORD}).status_code
        == 401
    )


def test_login_page_redirects_when_logged_in(user):
    response = user.get("/login?next=/design-tool")
    assert (response.status_code, response.location) == (302, "/design-tool")


def test_oversized_login_body_is_rejected(anon):
    assert do_login(anon, "x" * (auth.MAX_LOGIN_BODY + 1)).status_code == 413


@pytest.mark.parametrize(
    "target",
    [
        None,
        "",
        "foo",
        "//evil.example",
        "///evil.example",
        "https://evil.example",
        "javascript:alert(1)",
        "/\\evil.example",
        "\\\\evil.example",
        "/\t/evil.example",
        "/a\r\nSet-Cookie: x=1",
        "/\x7f",
        " /a",
        "/login",
        "/login/",
        "/login?next=/login",
    ],
)
def test_safe_next_rejects(target):
    assert auth.safe_next(target) == "/"


@pytest.mark.parametrize("target", ["/", "/design-tool", "/invite/a/b==?x=//y", "/login-x", "/ä"])
def test_safe_next_accepts(target):
    assert auth.safe_next(target) == target


def test_login_never_redirects_off_site(anon):
    assert do_login(anon, next_url="//evil.example").location == "/"


# ── Session cookie ────────────────────────────────────────────────────────────


def test_cookie_flags_over_http(anon):
    cookie = cookie_header(do_login(anon))
    assert "HttpOnly" in cookie
    assert "SameSite=Lax" in cookie
    assert "Path=/" in cookie
    assert "Secure" not in cookie
    assert re.search(r"Expires=", cookie)


def test_cookie_is_secure_behind_https_proxy(anon):
    assert "Secure" in cookie_header(do_login(anon, headers={"X-Forwarded-Proto": "https"}))


def test_cookie_is_secure_over_direct_https(anon):
    assert "Secure" in cookie_header(do_login(anon, base_url="https://localhost"))


def test_cookie_lasts_a_year_and_is_refreshed(user):
    from datetime import UTC, datetime
    from email.utils import parsedate_to_datetime

    cookie = cookie_header(user.get("/api/events"))
    expires = parsedate_to_datetime(re.search(r"Expires=([^;]+)", cookie).group(1))
    assert abs((expires - datetime.now(UTC)).total_seconds() - YEAR) < 60


def test_forged_cookie_is_rejected(anon):
    anon.set_cookie("kp_session", "eyJhdXRoZW50aWNhdGVkIjp0cnVlfQ.aaaaaa.bbbbbbbbbbbb")
    assert anon.get("/api/events").status_code == 401


def test_session_survives_restart_but_not_password_change(user):
    auth.configure_auth(main.app, PASSWORD)
    assert user.get("/api/events").status_code == 200

    auth.configure_auth(main.app, "ein-anderes-passwort")
    assert user.get("/api/events").status_code == 401


def test_cookie_holds_no_account_data(user):
    with user.session_transaction() as sess:
        assert set(sess) == {"token", "_permanent"}


# ── Throttling ────────────────────────────────────────────────────────────────


def test_throttle_per_ip(anon, clock):
    for _ in range(auth.MAX_FAILURES_PER_IP):
        assert do_login(anon, "falsch", ip="203.0.113.1").status_code == 401
        clock[0] += 60
    response = do_login(anon, ip="203.0.113.1")  # correct password, still refused
    assert response.status_code == 429
    assert response.headers["Retry-After"] == str(auth.THROTTLE_WINDOW - 5 * 60)
    assert response.headers["Cache-Control"] == "no-store"
    assert "Zu viele Fehlversuche" in response.text

    assert do_login(main.app.test_client(), ip="203.0.113.2").status_code == 303

    clock[0] += auth.THROTTLE_WINDOW - 5 * 60
    assert do_login(anon, ip="203.0.113.1").status_code == 303


def test_success_resets_own_attempts_only(anon, clock):
    for ip in ("203.0.113.1", "203.0.113.2"):
        for _ in range(auth.MAX_FAILURES_PER_IP - 1):
            do_login(anon, "falsch", ip=ip)
    assert do_login(anon, ip="203.0.113.1").status_code == 303
    assert do_login(anon, "falsch", ip="203.0.113.1").status_code == 401
    assert do_login(anon, "falsch", ip="203.0.113.1").status_code == 401
    assert do_login(anon, "falsch", ip="203.0.113.2").status_code == 401
    assert do_login(anon, "falsch", ip="203.0.113.2").status_code == 429


def test_own_login_does_not_reset_guesses_at_other_accounts(anon, clock):
    """An account holder must not get unlimited guesses at the admin password."""
    db.redeem_user_invite(
        db.create_user_invite("hash").token_hash,
        auth.generate_password_hash(PASSWORD),
        username="eve",
    )
    for _ in range(auth.MAX_FAILURES_PER_IP - 1):
        assert do_login(anon, "falsch").status_code == 401
        assert do_login(anon, username="eve").status_code == 303
    assert do_login(anon, "falsch").status_code == 401
    assert do_login(anon, "falsch").status_code == 429


def test_throttle_global_and_bounded(clock):
    throttle = auth.LoginThrottle()
    for i in range(auth.MAX_FAILURES_TOTAL):
        assert throttle.reserve(f"ip-{i}", "x") == 0
    for i in range(1000):
        assert throttle.reserve(f"other-{i}", "x") == auth.THROTTLE_WINDOW
    assert len(throttle._attempts) == auth.MAX_FAILURES_TOTAL
    clock[0] += auth.THROTTLE_WINDOW
    assert throttle.reserve("other-1", "x") == 0
    assert len(throttle._attempts) == 1


def test_throttle_is_atomic():
    throttle = auth.LoginThrottle()
    with ThreadPoolExecutor(16) as pool:
        results = list(pool.map(lambda _: throttle.reserve("ip", "x"), range(200)))
    assert results.count(0) == auth.MAX_FAILURES_PER_IP


@pytest.mark.parametrize(
    ("remote", "forwarded", "expected"),
    [
        ("127.0.0.1", "203.0.113.9", "203.0.113.9"),
        ("172.30.32.1", "1.1.1.1, 203.0.113.9", "203.0.113.9"),
        ("8.8.8.8", "203.0.113.9", "8.8.8.8"),
        ("192.168.1.5", None, "192.168.1.5"),
        ("192.168.1.5", "unsinn", "192.168.1.5"),
        ("::1", "2001:db8::0001", "2001:db8::1"),
    ],
)
def test_client_ip(remote, forwarded, expected):
    headers = {"X-Forwarded-For": forwarded} if forwarded else {}
    with main.app.test_request_context(headers=headers, environ_base={"REMOTE_ADDR": remote}):
        assert auth._client_ip() == expected


# ── Status, logout, disabled mode ─────────────────────────────────────────────


def test_status_and_logout(anon):
    url = "/api/auth/status"
    logged_out = {"enabled": True, "authenticated": False, "user": None, "features": {}}
    assert anon.get(url).get_json() == logged_out
    do_login(anon)
    value = anon.get_cookie("kp_session").value
    body = anon.get(url).get_json()
    assert (body["enabled"], body["authenticated"]) == (True, True)
    assert body["user"] == {
        "id": db.find_user("admin").id,
        "username": "admin",
        "first_name": "",
        "last_name": "",
        "name": "Admin",
        "avatar": None,
        "is_admin": True,
        "profile_complete": False,
    }
    assert anon.post("/api/auth/logout").get_json() == {"ok": True}
    assert anon.get(url).get_json() == logged_out
    # A copy of the cookie is worthless as well: the session ended on the server.
    anon.set_cookie("kp_session", value)
    assert anon.get("/api/events").status_code == 401


@pytest.mark.parametrize("password", [None, ""])
def test_disabled_mode_is_open(client, password):
    auth.configure_auth(main.app, password)
    assert not auth.auth_enabled(main.app)
    assert client.get("/").status_code == 200
    assert client.get("/api/events").status_code == 200
    assert client.get("/static/js/main.js").status_code == 200
    status = client.get("/api/auth/status").get_json()
    assert (status["enabled"], status["authenticated"]) == (False, True)
    assert status["user"]["username"] == "admin"
    response = client.get("/login?next=/design-tool")
    assert (response.status_code, response.location) == (302, "/design-tool")
    assert do_login(client, "egal").status_code == 302
    assert client.post("/api/auth/logout").get_json() == {"ok": True}


# ── Signing secret ────────────────────────────────────────────────────────────


def test_secret_is_stable_and_not_in_kv(user):
    secret = db.get_or_create_secret("session")
    assert len(secret) == 32
    assert db.get_or_create_secret("session") == secret
    assert db.get_or_create_secret("other") != secret
    for key in ("session", "app_secrets", "secret"):
        assert db.get_user_kv(db.find_user("admin").id, key) is None
        assert secret.hex() not in user.get(f"/api/kv/{key}").text


def test_secret_creation_race_uses_the_winner(test_engine, monkeypatch):
    """Simulate another process inserting the secret right before our commit."""
    winner = "ab" * 32

    class RacingSession(Session):
        def commit(self):
            self.rollback()
            with Session(test_engine) as other:
                other.add(AppSecretRow(name="race", value=winner))
                other.commit()
            raise IntegrityError("INSERT", {}, Exception("duplicate"))

    monkeypatch.setattr(db, "session", lambda: RacingSession(test_engine))
    assert db.get_or_create_secret("race") == bytes.fromhex(winner)


def test_service_worker_version_follows_the_frontend_files(anon, tmp_path, monkeypatch):
    shutil.copytree(main.BASE_DIR / "static", tmp_path / "static")
    monkeypatch.setattr(main, "BASE_DIR", tmp_path)
    first = anon.get("/service-worker.js")
    assert first.mimetype == "text/javascript"
    assert first.headers["Cache-Control"] == "no-cache"
    assert "konzertplaner-dev" not in first.text
    assert anon.get("/service-worker.js").text == first.text
    with (tmp_path / "static/js/list.js").open("a") as f:
        f.write("// neu\n")
    assert anon.get("/service-worker.js").text != first.text
