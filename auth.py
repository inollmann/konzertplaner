"""Accounts login for Konzertplaner.

The login is active when `KP_PASSWORD` is set or any account has a password.
Otherwise the app runs in open local mode, where every request acts as the first
admin. A device stays logged in through a signed cookie holding a random token;
it is valid as long as its row in `user_sessions` exists, so sessions can be
ended on the server.

Access is denied by default: every endpoint not listed as public below needs a
session, so new routes are protected automatically. The requesting account is
available through `current_user()`.
"""

import hashlib
import hmac
import ipaddress
import math
import posixpath
import secrets
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import cache
from urllib.parse import quote, urlsplit

from flask import (
    Flask,
    current_app,
    g,
    jsonify,
    make_response,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from flask.sessions import SecureCookieSessionInterface
from werkzeug.security import check_password_hash, generate_password_hash

import db
import setlist_videos
import setlists
from models import User
from validation import ApiError, check_new_password, check_person_name, check_username

EXTENSION_KEY = "kp_auth"
MAX_LOGIN_BODY = 16 * 1024

THROTTLE_WINDOW = 15 * 60  # seconds
MAX_FAILURES_PER_IP = 5
MAX_FAILURES_TOTAL = 100

PUBLIC_ENDPOINTS = {
    "login",
    "join",
    "auth_status",
    "service_worker",
    "calendar_feed",
    "homeassistant",
}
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
    "icon-maskable-192x192.png",
    "icon-maskable-512x512.png",
    "badge-96x96.png",
    "vendor/fonts-6.0.0/fonts.css",
    "vendor/fonts-6.0.0/bebas-neue-latin.woff2",
    "vendor/fonts-6.0.0/bebas-neue-latin-ext.woff2",
    "vendor/fonts-6.0.0/dm-sans-latin.woff2",
    "vendor/fonts-6.0.0/dm-sans-latin-ext.woff2",
}
ADMIN_STATIC_FILES = {"design_tool.html"}

_now = time.monotonic  # indirection so tests can control the clock


# ── Throttling ────────────────────────────────────────────────────────────────


class LoginThrottle:
    """Sliding-window limit for failed logins, per client IP and overall.

    Every attempt is recorded *before* the password is checked and only removed
    on success, so parallel requests cannot exceed the limit. Refused attempts
    are not recorded, hence at most MAX_FAILURES_TOTAL entries are kept.

    A success only clears the attempts for the same username: otherwise an
    account holder could guess other passwords without limit by logging in to
    their own account in between.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._attempts: deque[tuple[float, str, str]] = deque()  # oldest first

    def reserve(self, ip: str, username: str) -> int:
        """Record an attempt. Returns 0, or the seconds to wait if refused."""
        with self._lock:
            now = _now()
            while self._attempts and self._attempts[0][0] <= now - THROTTLE_WINDOW:
                self._attempts.popleft()
            blocking = []
            own = [a[0] for a in self._attempts if a[1] == ip]
            if len(own) >= MAX_FAILURES_PER_IP:
                blocking.append(own[0])
            if len(self._attempts) >= MAX_FAILURES_TOTAL:
                blocking.append(self._attempts[0][0])
            if blocking:
                return max(1, math.ceil(max(blocking) + THROTTLE_WINDOW - now))
            self._attempts.append((now, ip, username))
            return 0

    def clear(self, ip: str, username: str) -> None:
        with self._lock:
            self._attempts = deque(a for a in self._attempts if a[1:] != (ip, username))


# ── State & configuration ─────────────────────────────────────────────────────


@dataclass
class AuthState:
    enabled: bool = False
    throttle: LoginThrottle = field(default_factory=LoginThrottle)


def _state() -> AuthState:
    return current_app.extensions[EXTENSION_KEY]


def auth_enabled(app: Flask) -> bool:
    return app.extensions[EXTENSION_KEY].enabled


class _SessionInterface(SecureCookieSessionInterface):
    """Sets the Secure flag per request: the app is reachable through an HTTPS
    proxy as well as over plain HTTP in the LAN, where browsers would drop a
    Secure cookie."""

    def get_cookie_secure(self, app: Flask) -> bool:
        return request.is_secure or request.headers.get("X-Forwarded-Proto") == "https"

    def save_session(self, app: Flask, session, response) -> None:
        """Files and images do not renew the cookie, all other answers do. They are
        the same for everybody who may read them, and `Vary: Cookie` would keep
        browsers from reusing them, as the cookie changes with every renewal."""
        if session.modified or request.endpoint not in ("static", "serve_image"):
            super().save_session(app, session, response)


_FINGERPRINT = "kp_password_fingerprint"


def configure_auth(app: Flask, password: str | None) -> None:
    """Make sure the first admin exists and apply `KP_PASSWORD`.

    The password is only written when it differs from the last one applied, so
    it does not overwrite a password changed in the app, while setting a new
    `KP_PASSWORD` is the way back in. Removing it never opens the app again.
    """
    db.ensure_first_admin()
    secret = db.get_or_create_secret("session")
    app.secret_key = secret
    if password:
        # Hashed slowly on top of the HMAC: the secret is stored in the same
        # database, so a plain HMAC would allow fast offline guessing.
        mac = hmac.new(secret, password.encode("utf-8"), hashlib.sha256).hexdigest()
        known = db.get_secret_text(_FINGERPRINT)
        if not known or not check_password_hash(known, mac):
            db.reset_first_admin(
                generate_password_hash(password), _FINGERPRINT, generate_password_hash(mac)
            )
    enabled = bool(password) or db.any_password_set()
    app.extensions[EXTENSION_KEY] = AuthState(enabled=enabled)
    if not enabled:
        app.logger.warning("KP_PASSWORD ist nicht gesetzt: Die App ist ohne Anmeldung zugänglich.")


def init_auth(app: Flask, password: str | None = None) -> None:
    """Register routes and the access check, then configure. Call once per app."""
    app.config.update(
        PERMANENT_SESSION_LIFETIME=db.SESSION_LIFETIME,
        SESSION_REFRESH_EACH_REQUEST=True,
        SESSION_COOKIE_NAME="kp_session",
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
    )
    app.session_interface = _SessionInterface()
    app.before_request(_require_login)
    app.add_url_rule("/login", "login", login, methods=["GET", "POST"])
    app.add_url_rule("/join/<token>", "join", join, methods=["GET", "POST"])
    app.add_url_rule("/api/auth/logout", "auth_logout", logout, methods=["POST"])
    app.add_url_rule("/api/auth/status", "auth_status", status, methods=["GET"])
    configure_auth(app, password)


# ── Current account & sessions ────────────────────────────────────────────────


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _load_user() -> User | None:
    """The account behind this request, looked up once per request."""
    if "user" not in g:
        g.user, g.session_id = None, None
        token = session.get("token")
        if not _state().enabled:
            g.user = db.ensure_first_admin()
        elif isinstance(token, str) and (found := db.resolve_user_session(hash_token(token))):
            g.user, g.session_id = found[0], found[1].id
    return g.user


def current_user() -> User:
    """The requesting account. Only for routes behind the login."""
    user = _load_user()
    if user is None:
        raise ApiError(401, "Nicht angemeldet")
    return user


def bearer_or_current_user(resolve: Callable[[str], User | None]) -> User:
    """For public endpoints that also accept a token in the header. `resolve` finds
    the account for its hash; a wrong token never falls back to the login."""
    header = request.headers.get("Authorization", "")
    if not header or not _state().enabled:
        return current_user()
    scheme, _, token = header.partition(" ")
    user = resolve(hash_token(token.strip())) if scheme.lower() == "bearer" else None
    if user is None:
        raise ApiError(401, "Zugang ungültig oder beendet")
    return user


def require_admin() -> User:
    user = current_user()
    if not user.is_admin:
        raise ApiError(403, "Nur für Administratoren")
    return user


def user_json(user: User, person: dict | None = None) -> dict:
    """An account as shown to itself and to admins. `person` saves the lookup of
    the public part when it is already known."""
    return {
        **(person or db.get_people()[user.id]),
        "username": user.username,
        "first_name": user.first_name,
        "last_name": user.last_name,
        "is_admin": user.is_admin,
        "profile_complete": bool(user.first_name and user.last_name),
    }


def _end_session() -> None:
    token = session.get("token")
    if isinstance(token, str):
        db.delete_session_by_token(hash_token(token))
    session.clear()


def _start_session(user: User) -> None:
    """Log this device in as `user`, replacing any previous session."""
    _end_session()
    token = secrets.token_urlsafe(32)
    db.create_user_session(user.id, hash_token(token), request.headers.get("User-Agent", ""))
    session["token"] = token
    session.permanent = True


# ── Password check ────────────────────────────────────────────────────────────


@cache
def _dummy_hash() -> str:
    return generate_password_hash(secrets.token_hex(16))


def check_credentials(username: str, password: str) -> tuple[User | None, int]:
    """Throttled password check. Returns the account (None if refused) and the
    seconds to wait if there were too many attempts. Unknown, disabled and
    password-less accounts cost the same time as a wrong password."""
    throttle, ip = _state().throttle, _client_ip()
    wait = throttle.reserve(ip, username)
    if wait:
        return None, wait
    user = db.find_user(username)
    known = user.password_hash if user else None
    matches = check_password_hash(known or _dummy_hash(), password)
    if not (user and known and matches) or user.disabled:
        return None, 0
    throttle.clear(ip, username)
    return user, 0


def throttle_message(wait: int) -> str:
    minutes = math.ceil(wait / 60)
    unit = "Minute" if minutes == 1 else "Minuten"
    return f"Zu viele Fehlversuche. Bitte in {minutes} {unit} erneut versuchen."


# ── Helpers ───────────────────────────────────────────────────────────────────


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


def _is_admin_file() -> bool:
    if request.endpoint != "static":
        return False
    # Compare what will be opened: "js/../x" is x, and some file systems ignore case.
    name = posixpath.normpath((request.view_args or {}).get("filename", ""))
    return name.lower() in ADMIN_STATIC_FILES


def _require_login():
    if _is_public():
        return None
    if _load_user():
        if _is_admin_file():
            require_admin()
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
    # Readable without a session: keep the request body small.
    request.max_content_length = MAX_LOGIN_BODY
    next_url = safe_next(request.values.get("next"))
    if not _state().enabled or (request.method != "POST" and _load_user()):
        return _no_store(redirect(next_url))
    if request.method != "POST":
        return _login_page(next_url)

    # Cut off so that the throttle never stores long strings.
    username = request.form.get("username", "").strip().lower()[:64]
    user, wait = check_credentials(username, request.form.get("password", ""))
    if wait:
        response = _login_page(next_url, throttle_message(wait), 429, username)
        response.headers["Retry-After"] = str(wait)
        return response
    if not user:
        return _login_page(next_url, "Benutzername oder Passwort falsch", 401, username)
    _start_session(user)
    return _no_store(redirect(next_url, 303))


def _login_page(next_url: str, error: str | None = None, code: int = 200, username: str = ""):
    html = render_template("login.html", next_url=next_url, error=error, username=username)
    return _no_store(make_response(html, code))


def join(token: str):
    """Redeem a single-use link: create an account or reset a password."""
    request.max_content_length = MAX_LOGIN_BODY
    token_hash = hash_token(token)
    found = db.get_user_invite(token_hash) if _state().enabled else None
    if not found:
        return _join_page("invalid", code=404)
    invite, user = found
    mode = "reset" if user else "invite"
    form = request.form
    fields = {key: form.get(key, "") for key in ("first_name", "last_name", "username")}
    if user:
        fields = {key: getattr(user, key) for key in fields} | {"name": user.first_name}
    else:
        inviter = db.get_people().get(invite.created_by)
        fields["inviter"] = inviter["name"] if inviter else ""
    if request.method != "POST":
        return _join_page(mode, **fields)

    try:
        new = {}
        if not user:
            new = {
                "first_name": check_person_name(fields["first_name"], "Vorname"),
                "last_name": check_person_name(fields["last_name"], "Nachname"),
                "username": check_username(fields["username"]),
            }
        password = check_new_password(form.get("password"))
        if password != form.get("password2"):
            raise ApiError(400, "Die Passwörter stimmen nicht überein.")
        user = db.redeem_user_invite(token_hash, generate_password_hash(password), **new)
    except ApiError as e:
        return _join_page(mode, e.message, e.status, **fields)
    if not user:
        return _join_page("invalid", code=404)
    _start_session(user)
    return _private(redirect("/", 303))


def _join_page(mode: str, error: str | None = None, code: int = 200, **fields: str):
    context = {"first_name": "", "last_name": "", "username": "", "inviter": ""} | fields
    html = render_template("join.html", mode=mode, error=error, **context)
    return _private(make_response(html, code))


def _private(response):
    """The URL contains a secret: do not store it or pass it on."""
    response.headers["Referrer-Policy"] = "no-referrer"
    return _no_store(response)


def logout():
    _end_session()
    return _no_store(jsonify({"ok": True}))


def status():
    """In local mode `user` is the admin account and `enabled` is false."""
    user = _load_user()
    return _no_store(
        jsonify(
            {
                "enabled": _state().enabled,
                "authenticated": user is not None,
                "user": user_json(user) if user else None,
                "features": {
                    "setlists": setlists.enabled(),
                    "setlist_videos": setlist_videos.enabled(),
                    "songs": _state().enabled,
                    "push": _state().enabled,
                    "calendar": _state().enabled,
                }
                if user
                else {},
            }
        )
    )
