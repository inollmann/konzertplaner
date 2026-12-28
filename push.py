"""Web Push: notifications on devices where the app is not open.

`notifications` is the queue: `events.create_notification()` marks every new row
as `push_pending` in the caller's transaction, so what is rolled back is never
sent and a restart loses nothing. The commit only wakes the thread, which claims
the marked rows and sends them. No DB session is open during a request.

A subscription belongs to a login session (one per device). It is only used while
that session is valid, so logging out, removing a device, changing the password,
locking and deleting an account all end the messages at once. Without a login
there are no sessions and therefore no push.

Encryption (RFC 8291, RFC 8188) and the server's identity (VAPID, RFC 8292) need
nothing but `cryptography`. Endpoints and keys of the devices are never logged.
"""

import base64
import binascii
import hashlib
import json
import logging
import os
import re
import threading
import time
from collections import deque
from datetime import UTC, date, datetime, timedelta
from email.utils import parsedate_to_datetime
from functools import lru_cache
from typing import NamedTuple
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import requests
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import delete, event, update
from sqlmodel import Session, select

import db
import events
import reminders
import songs
import tour_watch
from models import Notification, PushSubscription, User, UserSession
from validation import ApiError, clean_flag

_log = logging.getLogger(__name__)

# ── Kinds ─────────────────────────────────────────────────────────────────────

# What an account can switch off, with the types of notifications behind it.
KINDS = {
    "dates": ("new_dates",),
    "changes": (events.EVENT_CHANGE,),
    "tickets": ("ticket_request", "ticket_accepted", "ticket_declined"),
    "shares": ("share",),
    "friends": ("friend_request", "friend_accepted"),
    "songs": ("songs_ready", "song_reminder"),
    "reminders": (reminders.TOMORROW,),
    "ratings": (reminders.RATE,),
}
_KIND_OF = {type_: kind for kind, types in KINDS.items() for type_ in types}
# News of the app wait for the day; news from people are sent at once.
_DAYTIME_KINDS = ("dates", "changes", "songs", "reminders", "ratings")
_ZONE = ZoneInfo("Europe/Berlin")
_DAY = range(9, 21)  # hours

_KV_KEY = "push:kinds"  # the colon keeps it out of reach of `/api/kv/<key>`


def is_daytime(now: datetime) -> bool:
    return now.astimezone(_ZONE).hour in _DAY


def _today(now: datetime) -> date:
    return now.astimezone(_ZONE).date()


def _may_send(type_: str, now: datetime) -> bool:
    return _KIND_OF.get(type_) not in _DAYTIME_KINDS or is_daytime(now)


def get_kinds(user_id: str) -> dict[str, bool]:
    stored = db.get_user_kv(user_id, _KV_KEY)
    stored = stored if isinstance(stored, dict) else {}
    return {kind: stored.get(kind) is not False for kind in KINDS}


def set_kinds(user_id: str, changes: dict) -> dict[str, bool]:
    if not changes or not set(changes) <= set(KINDS):
        raise ApiError(400, "Ungültige Anfrage")
    kinds = get_kinds(user_id) | {kind: clean_flag(value) for kind, value in changes.items()}
    db.set_user_kv(user_id, _KV_KEY, kinds)
    return kinds


# ── Text of a message (pure) ──────────────────────────────────────────────────

MAX_TITLE, MAX_BODY = 120, 300  # characters; keeps the message far below 3 KB
_SHOWN_DATES = 3
_MONTHS = (
    "Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August",
    "September", "Oktober", "November", "Dezember",
)  # fmt: skip


def _short(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _day(value: str | None) -> str:
    try:
        return f"{date.fromisoformat(value or ''):%d.%m.%Y}"
    except ValueError:
        return ""


def _place(d: dict) -> str:
    return ", ".join(filter(None, (d.get("venue"), d.get("city"))))


def _event_line(ev: dict) -> str:
    days = " – ".join(filter(None, (_day(ev["date"]), _day(ev["end_date"]))))
    return " · ".join(filter(None, (ev["title"], days, _place(ev))))


def _month(month: str) -> str:
    return _MONTHS[int(month[5:]) - 1]


def _deadline(month: str) -> str:
    """The last day before a month, e.g. `31. Januar`."""
    last = date.fromisoformat(f"{month}-01") - timedelta(days=1)
    return f"{last.day}. {_MONTHS[last.month - 1]}"


def _listed(label: str, names: list[str], limit: int) -> str:
    """As many names as fit into `limit` characters, "" if there is not even one."""
    for shown in range(len(names), 0, -1):
        rest = len(names) - shown
        text = f"{label}: {', '.join(names[:shown])}" + (f" und {rest} weitere" if rest else "")
        if len(text) <= limit:
            return text
    return ""


def _reminder_body(n: dict) -> str:
    """When and where, then what will be played, as far as it fits."""
    ev, details = n["event"], n.get("details") or {}
    days = " – ".join(filter(None, (_day(ev["date"]), _day(ev["end_date"]))))
    time_ = f"{details['time']} Uhr" if details.get("time") else ""
    head = _short(" · ".join(filter(None, (days, time_, _place(ev)))), 120)
    acts = details.get("setlists") or []
    left = MAX_BODY - len(head) - 1
    if len(acts) == 1:
        lines = [_listed("Erwartete Setlist (setlist.fm)", acts[0][1], left)]
    elif acts:
        title = "Erwartete Setlists (setlist.fm)"
        share = (left - len(title) - 1) // len(acts) - 1
        lines = [_listed(_short(name, 40), songs, share) for name, songs in acts]
        lines = [title, *lines] if any(lines) else []
    else:
        lines = [_listed("Mit", details.get("bands") or [], left)]
    return "\n".join(filter(None, (head, *lines)))


def _change_title(change: dict) -> str:
    if change["cancelled"]:
        return "Laut Eventim abgesagt"
    return "Laut Eventim verlegt" if change["date"] else "Neuer Ort laut Eventim"


def _change_body(ev: dict, change: dict) -> str:
    if change["cancelled"]:
        return _event_line(ev)
    lines = [ev["title"]]
    if change["date"]:
        time_ = f"{change['time']} Uhr" if change["time"] else ""
        new = " · ".join(filter(None, (_day(change["date"]), time_)))
        lines.append(f"Neuer Termin: {new} (bisher {_day(change['old_date'])})")
    if change["venue"]:
        lines.append(f"Neuer Ort: {_place(change)}")
    return "\n".join(lines)


def describe(n: dict) -> tuple[str, str] | None:
    """Title and text for an entry of `events.list_notifications()`, worded like in
    the app (`notifications.js`). None if there is nothing left to tell. Messages of
    ticket requests stay in the app."""
    who = (n["actor"] or {}).get("name") or "Ein gelöschtes Konto"
    ev, request = n["event"], n["request"] or {}
    match n["type"]:
        case "share" if ev:
            return f"{who} hat ein Event mit dir geteilt", _event_line(ev)
        case "ticket_request" if ev and request.get("status") == "pending":
            return f"{who} hat Tickets für dich eingetragen", _event_line(ev)
        case "ticket_accepted" if ev:
            return f"{who} hat deine Ticket-Anfrage angenommen", _event_line(ev)
        case "ticket_declined" if ev:
            return f"{who} hat deine Ticket-Anfrage abgelehnt", _event_line(ev)
        case "friend_request" if n["actor"] and n.get("friend_status") == "pending":
            return f"{who} möchte mit dir befreundet sein", "Tippe, um zu antworten."
        case "friend_accepted" if n["actor"]:
            return (
                f"{who} hat deine Freundschaftsanfrage angenommen",
                "Ihr seht jetzt gegenseitig eure Events.",
            )
        case "songs_ready":
            return (
                f"Die Songs des Monats {_month(n['month'])} sind da",
                "Hör rein, was deine Freunde empfehlen.",
            )
        case "song_reminder":
            return (
                f"Wähle deinen Song für {_month(n['month'])}",
                f"Noch bis {_deadline(n['month'])}",
            )
        case events.EVENT_CHANGE if ev:
            return f"{_change_title(n['change'])}: {ev['title']}", _change_body(ev, n["change"])
        case reminders.TOMORROW if ev:
            return f"Morgen: {ev['title']}", _reminder_body(n)
        case reminders.RATE if ev:
            place = " · ".join(filter(None, (_day(n["reminder_date"]), _place(ev))))
            return f"Wie war {ev['title']}?", f"{place}\nTippe, um zu bewerten."
        case "new_dates" if n["dates"]:
            shown = n["dates"][:_SHOWN_DATES]
            lines = [
                _short(" · ".join(filter(None, (_day(d.get("date")), _place(d)))), 90)
                for d in shown
            ]
            if (more := n["total"] - len(shown)) > 0:
                lines.append(f"und {more} weitere")
            title = "Neuer Termin" if n["total"] == 1 else "Neue Termine"
            return f"{title}: {n['artist']['name']}", "\n".join(lines)
    return None


def message(n: dict) -> dict | None:
    """What the service worker gets. It finds the target of a click by the id."""
    text = describe(n)
    if not text:
        return None
    return {
        "id": n["id"],
        "type": n["type"],
        "event": n["event"]["id"] if n["event"] else None,
        "title": _short(text[0], MAX_TITLE),
        "body": _short(text[1], MAX_BODY),
    }


# ── Encryption (RFC 8291) ─────────────────────────────────────────────────────

_RECORD_SIZE = 4096


def b64encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64decode(text: str) -> bytes:
    return base64.b64decode(text + "=" * (-len(text) % 4), altchars=b"-_", validate=True)


def _public_bytes(key: ec.EllipticCurvePrivateKey) -> bytes:
    return key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )


def _hkdf(salt: bytes, secret: bytes, info: bytes, length: int) -> bytes:
    return HKDF(hashes.SHA256(), length, salt, info).derive(secret)


def encrypt(
    data: bytes,
    p256dh: bytes,
    auth: bytes,
    *,
    key: ec.EllipticCurvePrivateKey | None = None,
    salt: bytes | None = None,
) -> bytes:
    """Encrypt for one device. `key` and `salt` must be new for every message; only
    the test with the example of the RFC passes them."""
    key = key or ec.generate_private_key(ec.SECP256R1())
    salt = salt or os.urandom(16)
    device = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh)
    own = _public_bytes(key)
    shared = key.exchange(ec.ECDH(), device)
    secret = _hkdf(auth, shared, b"WebPush: info\0" + p256dh + own, 32)
    content_key = _hkdf(salt, secret, b"Content-Encoding: aes128gcm\0", 16)
    nonce = _hkdf(salt, secret, b"Content-Encoding: nonce\0", 12)
    header = salt + _RECORD_SIZE.to_bytes(4) + bytes([len(own)]) + own
    # 0x02 ends the last (here the only) record.
    return header + AESGCM(content_key).encrypt(nonce, data + b"\x02", None)


# ── Identity of this server (VAPID, RFC 8292) ─────────────────────────────────

# Tells the push services whom to contact. The same for every installation, so it
# reveals nothing about this one. Apple rejects made-up addresses.
_CONTACT = "https://github.com/inollmann/konzertplaner"
_ORDER = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551  # of P-256
_TOKEN_PERIOD = 6 * 60 * 60  # seconds; at most 24 h are allowed


@lru_cache(maxsize=2)
def _vapid_key(secret: bytes) -> ec.EllipticCurvePrivateKey:
    return ec.derive_private_key(int.from_bytes(secret) % (_ORDER - 1) + 1, ec.SECP256R1())


def _own_key() -> ec.EllipticCurvePrivateKey:
    """Created on first use. A new key would make all subscriptions useless."""
    return _vapid_key(db.get_or_create_secret("push_vapid"))


def public_key() -> str:
    return b64encode(_public_bytes(_own_key()))


@lru_cache(maxsize=32)
def _token(key: ec.EllipticCurvePrivateKey, audience: str, period: int) -> str:
    """One token per service and period: Apple refuses new ones for every message."""
    claims = {"aud": audience, "exp": (period + 2) * _TOKEN_PERIOD, "sub": _CONTACT}
    parts = ({"typ": "JWT", "alg": "ES256"}, claims)
    signed = ".".join(b64encode(json.dumps(p, separators=(",", ":")).encode()) for p in parts)
    r, s = decode_dss_signature(key.sign(signed.encode(), ec.ECDSA(hashes.SHA256())))
    return f"{signed}.{b64encode(r.to_bytes(32) + s.to_bytes(32))}"


def authorization(endpoint: str) -> str:
    key = _own_key()
    audience = f"https://{urlsplit(endpoint).hostname}"
    token = _token(key, audience, int(time.time()) // _TOKEN_PERIOD)
    return f"vapid t={token}, k={b64encode(_public_bytes(key))}"


# ── Subscriptions ─────────────────────────────────────────────────────────────

MAX_DEVICES = 20  # per account; the oldest ones go first

# The endpoint comes from the client, and the server sends requests to it. Hence
# only the known push services, and no characters that URL parsers disagree on.
_ENDPOINT_RE = re.compile(r"https://([a-z0-9.-]+)(?::443)?/[A-Za-z0-9._~:%/?=&+-]+")
_HOSTS = ("fcm.googleapis.com", "updates.push.services.mozilla.com")
_DOMAINS = (".updates.push.services.mozilla.com", ".push.apple.com", ".notify.windows.com")


def is_push_service(endpoint) -> bool:
    if not isinstance(endpoint, str) or len(endpoint) > 2000:
        return False
    match = _ENDPOINT_RE.fullmatch(endpoint)
    return bool(match) and (match[1] in _HOSTS or match[1].endswith(_DOMAINS))


def _key_bytes(value) -> bytes:
    if not isinstance(value, str) or len(value) > 100:
        raise ValueError
    return b64decode(value.rstrip("="))


def clean_subscription(data: dict) -> dict[str, str]:
    """The JSON of the browser's `PushSubscription`, checked."""
    if not is_push_service(data.get("endpoint")):
        raise ApiError(400, "Der Push-Dienst dieses Browsers wird nicht unterstützt.")
    keys = data.get("keys")
    try:
        if not isinstance(keys, dict):
            raise ValueError
        p256dh, auth = _key_bytes(keys.get("p256dh")), _key_bytes(keys.get("auth"))
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh)
        if len(p256dh) != 65 or len(auth) != 16:
            raise ValueError
    except (ValueError, binascii.Error):
        raise ApiError(400, "Ungültige Anfrage") from None
    return {
        "endpoint": data["endpoint"],
        "p256dh": b64encode(p256dh),
        "auth": b64encode(auth),
    }


def subscribe(user_id: str, session_id: str, data: dict) -> None:
    """Use this device, replacing its former subscription."""
    fields = clean_subscription(data)
    with db.write_session() as s:
        login = s.get(UserSession, session_id)
        if not login or login.user_id != user_id:
            raise ApiError(401, "Nicht angemeldet")  # logged out meanwhile
        # Another account may have used the same browser before.
        s.execute(
            delete(PushSubscription).where(
                (PushSubscription.session_id == session_id)
                | (PushSubscription.endpoint == fields["endpoint"])
            )
        )
        _delete_orphans(s)
        s.add(PushSubscription(session_id=session_id, user_id=user_id, **fields))
        s.flush()
        devices = s.exec(
            select(PushSubscription.session_id)
            .where(PushSubscription.user_id == user_id, PushSubscription.session_id != session_id)
            .order_by(PushSubscription.created_at.desc())
        ).all()
        s.execute(
            delete(PushSubscription).where(
                PushSubscription.session_id.in_(devices[MAX_DEVICES - 1 :])
            )
        )


def unsubscribe(session_id: str) -> None:
    with db.write_session() as s:
        s.execute(delete(PushSubscription).where(PushSubscription.session_id == session_id))


def _delete_orphans(s: Session) -> None:
    """Those of ended sessions. They are not used anymore anyway, see `_active()`."""
    s.execute(delete(PushSubscription).where(PushSubscription.session_id.not_in(_sessions())))


def _sessions():
    return (
        select(UserSession.id)
        .join(User, User.id == UserSession.user_id)
        .where(User.disabled.is_(False), UserSession.last_seen >= db._session_cutoff())
    )


def _active():
    """The only query for subscriptions to send to: those of valid sessions."""
    return (
        select(PushSubscription)
        .join(
            UserSession,
            (UserSession.id == PushSubscription.session_id)
            & (UserSession.user_id == PushSubscription.user_id),
        )
        .where(UserSession.id.in_(_sessions()))
    )


def _devices(user_id: str, session_id: str | None = None) -> list[PushSubscription]:
    query = _active().where(PushSubscription.user_id == user_id)
    if session_id:
        query = query.where(PushSubscription.session_id == session_id)
    with db.session() as s:
        return list(s.exec(query))


def device_state(user_id: str, session_id: str) -> dict:
    """What the browser needs to know. The endpoint is its own."""
    devices = _devices(user_id, session_id)
    return {
        "public_key": public_key(),
        "endpoint": devices[0].endpoint if devices else None,
        "kinds": get_kinds(user_id),
    }


# ── Sending ───────────────────────────────────────────────────────────────────

_TIMEOUT = (5, 10)  # seconds: connect, read
_DAYS = 24 * 60 * 60
# How long the push service keeps a message for a device that is offline.
_TTL = {"dates": 3 * _DAYS, "songs": _DAYS, "ratings": 3 * _DAYS, "test": 300}
_DEFAULT_TTL = 7 * _DAYS


def _ttl(kind: str, now: datetime) -> int:
    if kind == "reminders":  # "tomorrow" is wrong after midnight
        midnight = datetime.combine(_today(now) + timedelta(days=1), datetime.min.time(), _ZONE)
        return int((midnight.astimezone(UTC) - now).total_seconds())
    return _TTL.get(kind, _DEFAULT_TTL)


class Answer(NamedTuple):
    status: int  # 0: no answer
    retry_after: str = ""

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    @property
    def gone(self) -> bool:
        return self.status in (404, 410)

    @property
    def temporary(self) -> bool:
        return self.status in (0, 429) or self.status >= 500


def _post(url: str, body: bytes, headers: dict[str, str]) -> Answer:
    """The only request to the push services. Reads no content, follows nothing."""
    if os.environ.get("KP_TESTING") == "1":
        raise AssertionError("tests must not send")
    try:
        with requests.post(
            url, data=body, headers=headers, timeout=_TIMEOUT, allow_redirects=False, stream=True
        ) as r:
            return Answer(r.status_code, r.headers.get("Retry-After", ""))
    except requests.RequestException:
        return Answer(0)


def _send(device: PushSubscription, msg: dict) -> Answer:
    if not is_push_service(device.endpoint):
        return Answer(410)  # e.g. the list got shorter
    kind = _KIND_OF.get(msg["type"], msg["type"])
    data = json.dumps(msg, ensure_ascii=False, separators=(",", ":")).encode()
    headers = {
        "Authorization": authorization(device.endpoint),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": str(_ttl(kind, datetime.now(UTC))),
        "Urgency": "normal" if kind in _DAYTIME_KINDS else "high",
        # A repeated message replaces the first one if that did arrive after all.
        "Topic": hashlib.sha256(msg["id"].encode()).hexdigest()[:32],
    }
    body = encrypt(data, b64decode(device.p256dh), b64decode(device.auth))
    answer = _post(device.endpoint, body, headers)
    _save_answer(device, answer)
    return answer


def _save_answer(device: PushSubscription, answer: Answer) -> None:
    # With the endpoint: the device may have renewed its subscription meanwhile.
    own = (
        PushSubscription.session_id == device.session_id,
        PushSubscription.endpoint == device.endpoint,
    )
    if answer.gone:
        change = delete(PushSubscription).where(*own)
    elif answer.ok:
        change = update(PushSubscription).where(*own).values(last_success_at=db.utcnow())
    else:
        host = urlsplit(device.endpoint).hostname
        _log.warning("Push service %s answered %s", host, answer.status or "nothing")
        return
    with db.write_session() as s:
        s.execute(change)


# ── Test message ──────────────────────────────────────────────────────────────

_TESTS, _TEST_WINDOW = 5, 10 * 60  # per account; seconds
_tests: dict[str, deque[float]] = {}
_tests_lock = threading.Lock()


def _throttle_test(user_id: str) -> None:
    now = time.monotonic()
    with _tests_lock:
        sent = _tests.setdefault(user_id, deque())
        while sent and sent[0] <= now - _TEST_WINDOW:
            sent.popleft()
        if len(sent) >= _TESTS:
            raise ApiError(429, "Zu viele Testnachrichten. Bitte warte ein paar Minuten.")
        sent.append(now)


def send_test(user_id: str, session_id: str) -> None:
    """Send to this device at once, so that the answer tells whether it worked."""
    devices = _devices(user_id, session_id)
    if not devices:
        raise ApiError(409, "Push ist auf diesem Gerät nicht eingeschaltet.")
    _throttle_test(user_id)
    msg = {
        "id": "test",
        "type": "test",
        "event": None,
        "title": "Konzertplaner",
        "body": "Push-Benachrichtigungen funktionieren auf diesem Gerät.",
    }
    answer = _send(devices[0], msg)
    if answer.gone:
        raise ApiError(409, "Die Anmeldung beim Push-Dienst ist abgelaufen. Schalte Push neu ein.")
    if not answer.ok:
        raise ApiError(502, "Der Push-Dienst hat die Nachricht nicht angenommen.")


# ── Rounds ────────────────────────────────────────────────────────────────────

_MAX_AGE = timedelta(hours=24)  # older news are left to the list in the app
_TRIES = 4
_RETRY, _MAX_RETRY = timedelta(minutes=1), timedelta(hours=1)
_MAX_RETRIES = 500  # waiting in memory; a restart drops them


class Job(NamedTuple):
    notification_id: str
    user_id: str
    session_id: str | None = None  # None: all devices of the account
    tries: int = 0
    due: datetime | None = None


_retries: list[Job] = []  # only used by the thread


def claim_pending(now: datetime) -> list[Job]:
    """Take the new notifications that may be sent now. A claimed one is never taken
    again, so several processes send nothing twice."""
    with db.session() as s:
        rows = s.exec(
            select(Notification)
            .where(Notification.push_pending.is_(True))
            .order_by(Notification.created_at, Notification.id)
        ).all()
    due = [n for n in rows if _may_send(n.type, now)]
    if not due:
        return []
    jobs = []
    with db.write_session() as s:
        for n in due:
            claimed = s.execute(
                update(Notification)
                .where(Notification.id == n.id, Notification.push_pending.is_(True))
                .values(push_pending=False)
            )
            if claimed.rowcount and now - db.as_utc(n.created_at) < _MAX_AGE:
                jobs.append(Job(n.id, n.user_id))
    return jobs


def _current_message(user_id: str, notification_id: str, now: datetime) -> dict | None:
    """Built from what the account sees in the app right now: nothing if it was read,
    withdrawn or switched off meanwhile."""
    n = next((n for n in events.list_notifications(user_id) if n["id"] == notification_id), None)
    if not n or n["read"] or not get_kinds(user_id).get(_KIND_OF.get(n["type"], ""), False):
        return None
    if "month" in n and (n["type"], n["month"]) not in songs.song_news(user_id):
        return None
    if n["type"] in events.REMINDERS:
        details = reminders.details(user_id, n, _today(now))
        if details is None:
            return None
        n["details"] = details
    return message(n)


def _retry_delay(answer: Answer, tries: int, now: datetime) -> timedelta:
    delay = _RETRY * 4**tries
    value = answer.retry_after.strip()
    try:
        if value.isascii() and value.isdigit():
            delay = max(delay, timedelta(seconds=min(int(value), 10**6)))
        elif value:
            delay = max(delay, db.as_utc(parsedate_to_datetime(value)) - now)
    except (ValueError, OverflowError):
        pass
    return min(delay, _MAX_RETRY)


def _deliver(job: Job, now: datetime) -> None:
    devices = _devices(job.user_id, job.session_id)
    msg = _current_message(job.user_id, job.notification_id, now) if devices else None
    if not msg or not _may_send(msg["type"], now):
        return
    for device in devices:
        answer = _send(device, msg)
        if answer.temporary and job.tries + 1 < _TRIES and len(_retries) < _MAX_RETRIES:
            due = now + _retry_delay(answer, job.tries, now)
            _retries.append(Job(*job[:2], device.session_id, job.tries + 1, due))


def run_round(now: datetime) -> None:
    waiting = _retries[:]
    _retries.clear()
    _retries.extend(j for j in waiting if j.due > now)
    for job in [j for j in waiting if j.due <= now] + claim_pending(now):
        try:
            _deliver(job, now)
        except Exception as e:
            _log.error("Sending a push message failed: %s", tour_watch._describe(e))


def run_hourly(now: datetime) -> None:
    """Reminders of concerts are only created here. News about songs otherwise only
    come up when somebody opens the app."""
    with db.write_session() as s:
        _delete_orphans(s)
    if not is_daytime(now):
        return
    with db.session() as s:
        users = {device.user_id for device in s.exec(_active())}
    for user_id in users:
        try:
            if get_kinds(user_id)["songs"]:
                songs.song_news(user_id)
        except Exception as e:
            _log.error("Looking for news about songs failed: %s", tour_watch._describe(e))
        try:
            kinds = get_kinds(user_id)
            types = [type_ for type_ in events.REMINDERS if kinds[_KIND_OF[type_]]]
            reminders.create_due(user_id, types, _today(now))
        except Exception as e:
            _log.error("Looking for reminders failed: %s", tour_watch._describe(e))


# ── Thread ────────────────────────────────────────────────────────────────────

_POLL = 60  # seconds: retries, the start of the day, other processes
_HOUR = 60 * 60

_wake = threading.Event()
_stop = threading.Event()  # only set by tests
_start_lock = threading.Lock()
_thread: threading.Thread | None = None


@event.listens_for(Session, "after_commit")
def _after_commit(s: Session) -> None:
    if s.info.pop(events.NOTIFIED, False):
        _wake.set()


def _run() -> None:
    next_hourly = time.monotonic() + _POLL
    while not _stop.is_set():
        _wake.wait(_POLL)
        _wake.clear()
        try:
            if time.monotonic() >= next_hourly:
                next_hourly = time.monotonic() + _HOUR
                run_hourly(datetime.now(UTC))
            run_round(datetime.now(UTC))
        except Exception as e:
            _log.error("Push messages failed: %s", tour_watch._describe(e))
            _stop.wait(_POLL)


def start(app, script: bool = False) -> bool:
    """Start the thread once per process, by the same rules as `tour_watch.start()`."""
    global _thread
    if os.environ.get("KP_TESTING") == "1" or tour_watch._is_reloader_parent(app, script):
        return False
    with _start_lock:
        if _thread:
            return False
        _thread = threading.Thread(target=_run, name="push", daemon=True)
        _thread.start()
    return True
