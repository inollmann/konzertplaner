"""Optional single-password login for Konzertplaner.

Enabled when a password is configured (`KP_PASSWORD`); without one the app stays
open. A successful login is remembered per device through a signed, rolling
one-year session cookie. The signing key is derived from a persisted random
secret *and* the password: restarts keep devices logged in, changing the
password logs all of them out.

Access is denied by default: every endpoint not listed as public below needs a
session, so new routes are protected automatically.
"""

import hashlib
import hmac
import ipaddress
import math
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import timedelta
from urllib.parse import quote, urlsplit

from flask import (
    Flask,
    current_app,
    jsonify,
    make_response,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from flask.sessions import SecureCookieSessionInterface

from db import get_or_create_secret

EXTENSION_KEY = "kp_auth"
SESSION_LIFETIME = timedelta(days=365)
MAX_LOGIN_BODY = 16 * 1024

THROTTLE_WINDOW = 15 * 60  # seconds
MAX_FAILURES_PER_IP = 5
MAX_FAILURES_TOTAL = 100

PUBLIC_ENDPOINTS = {"login", "auth_status", "service_worker"}
PUBLIC_STATIC_FILES = {
    "manifest.json",
    "style.css",
    "login.css",
    "login.js",
    "favicon.ico",
    "icon-32x32.png",
    "icon-180x180.png",
    "icon-192x192.png",
    "icon-512x512.png",
}

_now = time.monotonic  # indirection so tests can control the clock


# ── Throttling ────────────────────────────────────────────────────────────────


class LoginThrottle:
    """Sliding-window limit for failed logins, per client IP and overall.

    Every attempt is recorded *before* the password is checked and only removed
    on success, so parallel requests cannot exceed the limit. Refused attempts
    are not recorded, hence at most MAX_FAILURES_TOTAL entries are kept.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._attempts: deque[tuple[float, str]] = deque()  # oldest first

    def reserve(self, ip: str) -> int:
        """Record an attempt. Returns 0, or the seconds to wait if refused."""
        with self._lock:
            now = _now()
            while self._attempts and self._attempts[0][0] <= now - THROTTLE_WINDOW:
                self._attempts.popleft()
            blocking = []
            own = [t for t, attempt_ip in self._attempts if attempt_ip == ip]
            if len(own) >= MAX_FAILURES_PER_IP:
                blocking.append(own[0])
            if len(self._attempts) >= MAX_FAILURES_TOTAL:
                blocking.append(self._attempts[0][0])
            if blocking:
                return max(1, math.ceil(max(blocking) + THROTTLE_WINDOW - now))
            self._attempts.append((now, ip))
            return 0

    def clear(self, ip: str) -> None:
        with self._lock:
            self._attempts = deque(a for a in self._attempts if a[1] != ip)


# ── State & configuration ─────────────────────────────────────────────────────


@dataclass
class AuthState:
    password: str | None = None
    throttle: LoginThrottle = field(default_factory=LoginThrottle)


def _state() -> AuthState:
    return current_app.extensions[EXTENSION_KEY]


def auth_enabled(app: Flask) -> bool:
    return bool(app.extensions[EXTENSION_KEY].password)


class _SessionInterface(SecureCookieSessionInterface):
    """Sets the Secure flag per request: the app is reachable through an HTTPS
    proxy as well as over plain HTTP in the LAN, where browsers would drop a
    Secure cookie."""

    def get_cookie_secure(self, app: Flask) -> bool:
        return request.is_secure or request.headers.get("X-Forwarded-Proto") == "https"


def configure_auth(app: Flask, password: str | None) -> None:
    """(Re-)configure the password; an empty one disables the login."""
    app.extensions[EXTENSION_KEY] = AuthState(password=password or None)
    if not password:
        app.secret_key = None
        app.logger.warning("KP_PASSWORD ist nicht gesetzt: Die App ist ohne Anmeldung zugänglich.")
        return
    secret = get_or_create_secret("session")
    app.secret_key = hmac.new(secret, password.encode("utf-8"), hashlib.sha256).digest()


def init_auth(app: Flask, password: str | None = None) -> None:
    """Register routes and the access check, then configure. Call once per app."""
    app.config.update(
        PERMANENT_SESSION_LIFETIME=SESSION_LIFETIME,
        SESSION_REFRESH_EACH_REQUEST=True,
        SESSION_COOKIE_NAME="kp_session",
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
    )
    app.session_interface = _SessionInterface()
    app.before_request(_require_login)
    app.add_url_rule("/login", "login", login, methods=["GET", "POST"])
    app.add_url_rule("/api/auth/logout", "auth_logout", logout, methods=["POST"])
    app.add_url_rule("/api/auth/status", "auth_status", status, methods=["GET"])
    configure_auth(app, password)


# ── Helpers ───────────────────────────────────────────────────────────────────


def _is_authenticated() -> bool:
    return not _state().password or session.get("authenticated") is True


def _client_ip() -> str:
    """Client address for throttling. X-Forwarded-For is only honoured when the
    request comes from a local proxy; its last entry is the one that proxy added."""
    remote = request.remote_addr or "unknown"
    try:
        addr = ipaddress.ip_address(remote)
        if addr.is_private or addr.is_loopback:
            forwarded = request.headers.get("X-Forwarded-For", "").rsplit(",", 1)[-1].strip()
            return str(ipaddress.ip_address(forwarded))
    except ValueError:
        pass
    return remote


def safe_next(target: str | None) -> str:
    """Return `target` if it is a path within this app, else "/"."""
    if (
        not target
        or not target.startswith("/")
        or target.startswith("//")
        or "\\" in target
        or any(ord(c) < 32 or 127 <= ord(c) < 160 for c in target)
        or urlsplit(target).path.rstrip("/") == "/login"
    ):
        return "/"
    return target


def _no_store(response):
    response.headers["Cache-Control"] = "no-store"
    return response


# ── Access check ──────────────────────────────────────────────────────────────


def _is_public() -> bool:
    # Unknown URLs have no endpoint and are therefore not public either.
    if request.endpoint == "static":
        return (request.view_args or {}).get("filename") in PUBLIC_STATIC_FILES
    return request.endpoint in PUBLIC_ENDPOINTS


def _require_login():
    if _is_public() or _is_authenticated():
        return None
    is_page = not request.path.startswith(("/api/", "/static/"))
    if is_page and request.method in ("GET", "HEAD"):
        target = quote(request.path, safe="/:@!$&'()*+,;=~")
        if request.query_string:
            target += "?" + request.query_string.decode("latin-1")
        return _no_store(redirect(url_for("login", next=target)))
    response = jsonify({"error": "Nicht angemeldet"})
    response.status_code = 401
    response.headers["X-KP-Auth"] = "required"
    return _no_store(response)


# ── Routes ────────────────────────────────────────────────────────────────────


def login():
    # The only route reading a request body without a session: keep it small.
    request.max_content_length = MAX_LOGIN_BODY
    next_url = safe_next(request.values.get("next"))
    state = _state()
    if not state.password or (request.method != "POST" and _is_authenticated()):
        return _no_store(redirect(next_url))
    if request.method != "POST":
        return _login_page(next_url)

    ip = _client_ip()
    wait = state.throttle.reserve(ip)
    if wait:
        minutes = math.ceil(wait / 60)
        unit = "Minute" if minutes == 1 else "Minuten"
        error = f"Zu viele Fehlversuche. Bitte in {minutes} {unit} erneut versuchen."
        response = _login_page(next_url, error, 429)
        response.headers["Retry-After"] = str(wait)
        return response

    given = request.form.get("password", "").encode("utf-8")
    if not hmac.compare_digest(given, state.password.encode("utf-8")):
        return _login_page(next_url, "Falsches Passwort", 401)

    state.throttle.clear(ip)
    session.clear()
    session["authenticated"] = True
    session.permanent = True
    return _no_store(redirect(next_url, 303))


def _login_page(next_url: str, error: str | None = None, code: int = 200):
    html = render_template("login.html", next_url=next_url, error=error)
    return _no_store(make_response(html, code))


def logout():
    if _state().password:  # without a secret key the session is read-only
        session.clear()
    return _no_store(jsonify({"ok": True}))


def status():
    """`authenticated` is also true while the login is disabled (access granted)."""
    return _no_store(
        jsonify({"enabled": bool(_state().password), "authenticated": _is_authenticated()})
    )
