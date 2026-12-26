"""Push messages: encryption, VAPID, subscriptions, what is sent when, retries."""

import base64
import json
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import inspect
from sqlmodel import Session, select

import db
import events
import main
import models
import push
from models import Notification, PushSubscription, SongPick, UserSession

URL = "/api/account/push"
FCM = "https://fcm.googleapis.com/fcm/send/"
NOON = datetime.now(UTC).replace(hour=11, minute=0)  # daytime in Berlin all year
NIGHT = NOON.replace(hour=1)

# RFC 8291, section 5 and appendix A
RFC = {
    "text": "When I grow up, I want to be a watermelon",
    "server": "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
    "device": "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-"
    "AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "auth": "BTBZMqHH6r4Tts7J_aSIgg",
    "salt": "DGv6ra1nlYgDCS1FRnbzlw",
    "body": "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_"
    "c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAm"
    "S6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy"
    "4a-fN",
}


class Device:
    """A browser with a subscription, which can read its messages."""

    def __init__(self, name="a", host=FCM):
        self.endpoint = host + name
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.auth = name.encode().ljust(16, b"x")

    @property
    def public(self):
        return push._public_bytes(self.key)

    def json(self):
        keys = {"p256dh": push.b64encode(self.public), "auth": push.b64encode(self.auth)}
        return {"endpoint": self.endpoint, "expirationTime": None, "keys": keys}

    def read(self, body):
        salt, size, server = body[:16], int.from_bytes(body[16:20]), body[21:86]
        assert (size, body[20]) == (4096, 65)
        point = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), server)
        shared = self.key.exchange(ec.ECDH(), point)
        secret = push._hkdf(self.auth, shared, b"WebPush: info\0" + self.public + server, 32)
        key = push._hkdf(salt, secret, b"Content-Encoding: aes128gcm\0", 16)
        nonce = push._hkdf(salt, secret, b"Content-Encoding: nonce\0", 12)
        data = AESGCM(key).decrypt(nonce, body[86:], None)
        assert data[-1:] == b"\x02"
        return json.loads(data[:-1])


class Service:
    """Stands in for the push services."""

    def __init__(self):
        self.requests = []
        self.answers = []  # the next ones; 201 after that
        self.devices = {}

    def post(self, url, body, headers):
        assert not write_locked(), "sent inside a write session"
        self.requests.append((url, self.devices[url].read(body), headers))
        return self.answers.pop(0) if self.answers else push.Answer(201)

    def take(self):
        found, self.requests = self.requests, []
        return found

    def subscribe(self, client, name="a", host=FCM):
        device = Device(name, host)
        self.devices[device.endpoint] = device
        resp = client.put(URL, json=device.json())
        assert resp.status_code == 200, resp.get_json()
        return device


_writing = threading.local()


def write_locked():
    return getattr(_writing, "on", False)


@pytest.fixture(autouse=True)
def service(monkeypatch):
    original = db.write_session

    def tracked():
        from contextlib import contextmanager

        @contextmanager
        def run():
            with original() as s:
                _writing.on = True
                try:
                    yield s
                finally:
                    _writing.on = False

        return run()

    fake = Service()
    monkeypatch.setattr(db, "write_session", tracked)
    monkeypatch.setattr(push, "_post", fake.post)
    push._retries.clear()
    push._tests.clear()
    push._wake.clear()
    return fake


@pytest.fixture
def bob(accounts):
    return accounts.join("bob")


def share(accounts, to="bob", artist="Tool"):
    """The admin shares an event; returns its id."""
    concerts = [{"date": "2027-03-12", "city": "Berlin", "venue": "Arena"}]
    event = accounts.admin.post(
        "/api/events",
        json={"event_type": "tour", "artist": [artist], "comment": "geheim", "concerts": concerts},
    ).get_json()
    resp = accounts.admin.post(
        f"/api/events/{event['id']}/members", json={"user_ids": [accounts.ids[to]]}
    )
    assert resp.status_code == 200, resp.get_json()
    return event["id"]


def notify(user_id, type_="new_dates", **fields):
    if type_ == "new_dates" and "payload" not in fields:
        dates = [{"date": "2027-03-12", "venue": "Arena", "city": "Köln"}]
        fields["payload"] = {"artist": "Tool", "dates": dates, "total": 1}
    with db.write_session() as s:
        return events.create_notification(s, user_id, type_, **fields).id


# ── Encryption & VAPID ────────────────────────────────────────────────────────


def test_encrypts_the_example_of_the_rfc():
    key = ec.derive_private_key(int.from_bytes(push.b64decode(RFC["server"])), ec.SECP256R1())
    body = push.encrypt(
        RFC["text"].encode(),
        push.b64decode(RFC["device"]),
        push.b64decode(RFC["auth"]),
        key=key,
        salt=push.b64decode(RFC["salt"]),
    )
    assert push.b64encode(body) == RFC["body"]


def test_every_message_has_a_new_key_and_salt():
    device = Device()
    first, second = (push.encrypt(b"{}", device.public, device.auth) for _ in range(2))
    assert first[:16] != second[:16] and first[21:86] != second[21:86]
    assert device.read(first) == device.read(second) == {}


def test_vapid_token_is_signed_for_the_service():
    header = push.authorization("https://web.push.apple.com/abc")
    token, key = header.removeprefix("vapid t=").split(", k=")
    assert key == push.public_key()
    head, claims, signature = token.split(".")
    decoded = json.loads(push.b64decode(claims))
    assert json.loads(push.b64decode(head)) == {"typ": "JWT", "alg": "ES256"}
    assert decoded["aud"] == "https://web.push.apple.com"
    assert decoded["sub"].startswith("https://github.com/")
    left = decoded["exp"] - datetime.now(UTC).timestamp()
    assert 6 * 3600 <= left <= 12 * 3600

    raw = push.b64decode(signature)
    assert len(raw) == 64
    signature = encode_dss_signature(int.from_bytes(raw[:32]), int.from_bytes(raw[32:]))
    public = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), push.b64decode(key))
    public.verify(signature, f"{head}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))
    with pytest.raises(InvalidSignature):
        public.verify(signature, b"other", ec.ECDSA(hashes.SHA256()))


def test_the_key_stays_and_only_its_public_half_is_shown(accounts):
    state = accounts.admin.get(URL).get_json()
    assert state["public_key"] == accounts.admin.get(URL).get_json()["public_key"]
    assert len(push.b64decode(state["public_key"])) == 65
    secret = db.get_secret_text("push_vapid")
    assert secret and secret not in json.dumps(state)
    assert accounts.admin.get("/api/kv/push:kinds").status_code == 404


# ── Endpoints ─────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "endpoint",
    [
        FCM + "abc:APA91b_x-Y",
        "https://updates.push.services.mozilla.com/wpush/v2/gAAA=",
        "https://eu.updates.push.services.mozilla.com/wpush/v2/x",
        "https://web.push.apple.com/QOa",
        "https://api.push.apple.com:443/3/x",
        "https://wns2-par02p.notify.windows.com/w/?token=BQY%2bAA%3d",
    ],
)
def test_known_push_services(endpoint):
    assert push.is_push_service(endpoint)


@pytest.mark.parametrize(
    "endpoint",
    [
        None,
        "http://fcm.googleapis.com/x",
        "https://fcm.googleapis.com",
        "https://fcm.googleapis.com:8443/x",
        "https://fcm.googleapis.com./x",
        "https://fcm.googleapis.com.evil.test/x",
        "https://evil-fcm.googleapis.com/x",
        "https://user@fcm.googleapis.com/x",
        "https://fcm.googleapis.com@127.0.0.1/x",
        "https://127.0.0.1\\@fcm.googleapis.com/x",
        "https://127.0.0.1#@web.push.apple.com/x",
        "https://evilpush.apple.com/x",
        "https://127.0.0.1/x",
        "https://homeassistant.local/x",
        "https://fcm.googleapis.com/x\nHost: y",
        FCM + "x" * 2000,
    ],
)
def test_no_other_address(endpoint, accounts):
    assert not push.is_push_service(endpoint)
    data = Device().json() | {"endpoint": endpoint}
    assert accounts.admin.put(URL, json=data).status_code == 400


@pytest.mark.parametrize(
    "keys",
    [
        None,
        {},
        {"p256dh": 5, "auth": 5},
        {"p256dh": "ä", "auth": "ä"},
        {"p256dh": push.b64encode(b"\x04" + b"\x01" * 64), "auth": push.b64encode(b"x" * 16)},
        Device().json()["keys"] | {"auth": push.b64encode(b"x" * 15)},
    ],
)
def test_refuses_unusable_keys(accounts, keys):
    data = {"endpoint": FCM + "a", "keys": keys}
    assert accounts.admin.put(URL, json=data).status_code == 400


def test_the_request_follows_no_redirect(monkeypatch):
    seen = {}

    class Response:
        status_code, headers = 302, {"Location": "http://127.0.0.1/"}
        __enter__ = lambda self: self  # noqa: E731
        __exit__ = lambda *_: None  # noqa: E731

    def post(url, **kwargs):
        seen.update(kwargs)
        return Response()

    monkeypatch.undo()  # the real `_post`
    monkeypatch.setattr(push.requests, "post", post)
    with pytest.raises(AssertionError):
        push._post(FCM, b"", {})
    monkeypatch.setenv("KP_TESTING", "0")
    answer = push._post(FCM, b"", {})
    assert not (answer.ok or answer.gone or answer.temporary)
    assert seen["allow_redirects"] is False and seen["timeout"]


# ── Subscriptions ─────────────────────────────────────────────────────────────


def test_only_with_a_login(client, accounts):
    assert client.get(URL).status_code == 401
    assert client.put(URL, json=Device().json()).status_code == 401


def test_not_in_local_mode(client):
    assert client.get(URL).status_code == 400
    assert client.put(URL, json=Device().json()).status_code == 400
    assert client.get("/api/auth/status").get_json()["features"]["push"] is False


def test_one_subscription_per_device(accounts, bob, service):
    device = service.subscribe(bob)
    assert bob.get(URL).get_json()["endpoint"] == device.endpoint
    other = accounts.login("bob")
    assert other.get(URL).get_json()["endpoint"] is None

    renewed = service.subscribe(bob, "b")
    assert bob.get(URL).get_json()["endpoint"] == renewed.endpoint
    # The same browser, now used by the admin.
    service.subscribe(accounts.admin, "b")
    assert bob.get(URL).get_json()["endpoint"] is None

    assert accounts.admin.delete(URL).status_code == 200
    with db.session() as s:
        assert s.exec(select(PushSubscription)).all() == []


def test_limit_per_account(accounts, bob, service, monkeypatch):
    monkeypatch.setattr(push, "MAX_DEVICES", 2)
    clients = [bob, accounts.login("bob"), accounts.login("bob")]
    for i, client in enumerate(clients):
        service.subscribe(client, str(i))
    assert [bool(c.get(URL).get_json()["endpoint"]) for c in clients] == [False, True, True]


def _end_other_session(accounts, bob):
    phone = accounts.login("bob")
    sessions = phone.get("/api/account/sessions").get_json()
    other = next(s for s in sessions if not s["current"])
    phone.delete(f"/api/account/sessions/{other['id']}")


def _change_password(accounts, bob):
    data = {"current": "ein-gutes-passwort", "new": "noch-ein-passwort"}
    assert accounts.login("bob").put("/api/account/password", json=data).status_code == 200


def _expire(accounts, bob):
    with db.write_session() as s:
        for login in s.exec(select(UserSession)):
            login.last_seen = datetime.now(UTC) - timedelta(days=400)


@pytest.mark.parametrize(
    "end",
    [
        lambda accounts, bob: bob.post("/api/auth/logout"),
        _end_other_session,
        _change_password,
        _expire,
        lambda a, bob: a.admin.put(f"/api/users/{a.ids['bob']}", json={"disabled": True}),
        lambda a, bob: a.admin.delete(f"/api/users/{a.ids['bob']}"),
    ],
    ids=["logout", "remove-device", "password", "expired", "lock", "delete"],
)
def test_ends_with_the_login(accounts, bob, service, end):
    service.subscribe(bob)
    notify(accounts.ids["bob"])
    end(accounts, bob)
    push.run_round(NOON)
    assert service.take() == []
    push.run_hourly(NIGHT)
    with db.session() as s:
        assert s.exec(select(PushSubscription)).all() == []


# ── What is sent ──────────────────────────────────────────────────────────────


def test_a_shared_event(accounts, bob, service):
    device = service.subscribe(bob)
    service.subscribe(accounts.admin, "admin")
    eid = share(accounts)
    push.run_round(NIGHT)  # people do not wait for the day
    [(url, msg, headers)] = service.take()
    nid = bob.get("/api/notifications").get_json()[0]["id"]
    assert url == device.endpoint
    assert msg == {
        "id": nid,
        "type": "share",
        "event": eid,
        "title": "Admin hat ein Event mit dir geteilt",
        "body": "Tool · 12.03.2027 · Arena, Berlin",
    }
    assert headers["Content-Encoding"] == "aes128gcm"
    assert headers["Urgency"] == "high" and int(headers["TTL"]) > 0
    assert len(headers["Topic"]) == 32
    push.run_round(NOON)
    assert service.take() == []
    with db.session() as s:
        assert s.exec(select(PushSubscription.last_success_at)).all().count(None) == 1


def test_ticket_requests_without_their_message(accounts, bob, service):
    service.subscribe(bob)
    service.subscribe(accounts.admin, "admin")
    eid = share(accounts)
    push.run_round(NOON)
    service.take()
    [event] = accounts.admin.get("/api/events").get_json()
    resp = accounts.admin.post(
        f"/api/events/{eid}/ticket-requests",
        json={
            "concert_id": event["concerts"][0]["id"],
            "user_id": accounts.ids["bob"],
            "message": "Kostet 50 Euro",
        },
    )
    assert resp.status_code in (200, 201), resp.get_json()
    push.run_round(NOON)
    [(_, msg, _)] = service.take()
    assert msg["title"] == "Admin hat Tickets für dich eingetragen"
    assert "50 Euro" not in json.dumps(msg) and "geheim" not in json.dumps(msg)


def test_every_type_has_one_kind():
    source = Path(models.__file__).read_text(encoding="utf-8")
    comment = source.split("# 'share' | ")[1].split("type: str")[0]
    types = {"share"} | {part.strip(" '#\n") for part in comment.split("|")}
    assert types == set(push._KIND_OF)
    assert sum(map(len, push.KINDS.values())) == len(types)


DATE = {"date": "2027-03-12", "venue": "Arena", "city": "Köln"}
LAST = "Noch bis 31. Dezember"
BASE = {"id": "n", "actor": {"name": "Anna"}, "event": None, "request": None}


@pytest.mark.parametrize(
    ("n", "title", "body"),
    [
        ({"type": "friend_request", "friend_status": "pending"}, "Anna möchte", "Tippe"),
        ({"type": "friend_accepted"}, "Anna hat deine Freundschaftsanfrage", "Ihr seht"),
        ({"type": "songs_ready", "month": "2027-03"}, "Die Songs des Monats März", "Hör rein"),
        ({"type": "song_reminder", "month": "2027-01"}, "Wähle deinen Song für Januar", LAST),
        ({"type": "song_reminder", "month": "2028-03"}, "Wähle", "Noch bis 29. Februar"),
        (
            {"type": "new_dates", "artist": {"name": "Tool"}, "total": 5, "dates": [DATE] * 5},
            "Neue Termine: Tool",
            "12.03.2027 · Arena, Köln\n" * 3 + "und 2 weitere",
        ),
    ],
)  # fmt: skip
def test_wording(n, title, body):
    msg = push.message(BASE | n)
    assert msg["title"].startswith(title) and msg["body"].startswith(body)


def test_stays_small():
    dates = [{"date": "2027-03-12", "venue": "🎸" * 200, "city": "🎸" * 100}] * 30
    n = BASE | {"type": "new_dates", "artist": {"name": "🎸" * 300}, "dates": dates, "total": 99}
    assert len(json.dumps(push.message(n), ensure_ascii=False).encode()) < 3000


def test_nothing_about_what_is_settled(accounts, bob, service):
    service.subscribe(bob)
    share(accounts)
    [n] = bob.get("/api/notifications").get_json()
    bob.post("/api/notifications/read", json={"ids": [n["id"]]})
    push.run_round(NOON)
    accounts.admin.post("/api/friends/requests", json={"user_id": accounts.ids["bob"]})
    accounts.admin.delete(f"/api/friends/{accounts.ids['bob']}")
    push.run_round(NOON)
    assert service.take() == []


# ── After the commit ──────────────────────────────────────────────────────────


def test_wakes_only_after_the_commit(accounts):
    push._wake.clear()
    with pytest.raises(RuntimeError), db.write_session() as s:
        events.create_notification(s, accounts.ids["admin"], "share")
        assert not push._wake.is_set()
        raise RuntimeError
    assert not push._wake.is_set()
    with db.write_session() as s:
        events.create_notification(s, accounts.ids["admin"], "share")
        assert not push._wake.is_set()
    assert push._wake.is_set()


def test_takes_only_what_is_committed(tmp_path, monkeypatch):
    """With a real file, where every session has its own connection."""
    monkeypatch.setattr(db, "engine", db._make_engine(f"sqlite:///{tmp_path / 't.db'}"))
    models.SQLModel.metadata.create_all(db.engine)
    with db.write_session() as s:
        events.create_notification(s, "u", "share")
        assert push.claim_pending(NOON) == []
        s.rollback()
    assert push.claim_pending(NOON) == []
    nid = notify("u", "share")
    assert [j.notification_id for j in push.claim_pending(NOON)] == [nid]
    assert push.claim_pending(NOON) == []
    db.engine.dispose()


def test_old_databases_do_not_send_their_history(test_engine):
    with test_engine.connect() as c:
        c.exec_driver_sql("CREATE TEMP TABLE keep AS SELECT 1")
        c.exec_driver_sql("ALTER TABLE notifications DROP COLUMN push_pending")
        c.exec_driver_sql("INSERT INTO notifications (id, user_id, type, read, created_at) "
                          "VALUES ('n', 'u', 'share', 0, '2026-12-26 10:00:00')")  # fmt: skip
        models.add_missing_columns(c)
        c.commit()
        assert "push_pending" in {i["name"] for i in inspect(c).get_columns("notifications")}
    assert push.claim_pending(NOON) == []


# ── Preferences & time of day ─────────────────────────────────────────────────


def test_kinds(accounts, bob, service):
    service.subscribe(bob)
    assert bob.get(URL).get_json()["kinds"] == dict.fromkeys(push.KINDS, True)
    kinds = bob.patch(f"{URL}/kinds", json={"shares": False}).get_json()
    assert kinds == dict.fromkeys(push.KINDS, True) | {"shares": False}
    share(accounts)
    push.run_round(NOON)
    assert service.take() == []
    bob.patch(f"{URL}/kinds", json={"shares": True})
    push.run_round(NOON)  # nothing is sent later on
    assert service.take() == []
    for bad in ({}, {"other": True}, {"shares": 1}, []):
        assert bob.patch(f"{URL}/kinds", json=bad).status_code == 400
    assert accounts.admin.get(URL).get_json()["kinds"]["shares"] is True


@pytest.mark.parametrize(
    ("time", "day"),
    [("2027-01-10T07:59", False), ("2027-01-10T08:00", True), ("2027-01-10T19:59", True),
     ("2027-01-10T20:00", False), ("2027-07-10T07:00", True), ("2027-07-10T19:00", False)],
)  # fmt: skip
def test_daytime_in_berlin(time, day):
    assert push.is_daytime(datetime.fromisoformat(time + "+00:00")) is day


def test_dates_wait_for_the_morning(accounts, bob, service):
    service.subscribe(bob)
    notify(accounts.ids["bob"])
    push.run_round(NIGHT)
    assert service.take() == []
    push.run_round(NOON)
    [(_, msg, headers)] = service.take()
    assert (msg["title"], msg["body"]) == ("Neuer Termin: Tool", "12.03.2027 · Arena, Köln")
    assert headers["Urgency"] == "normal"


def test_leaves_out_old_news(accounts, bob, service):
    service.subscribe(bob)
    notify(accounts.ids["bob"])
    push.run_round(NOON + timedelta(days=2))
    push.run_round(NOON)
    assert service.take() == []


def _befriend(accounts, bob):
    accounts.admin.post("/api/friends/requests", json={"user_id": accounts.ids["bob"]})
    resp = bob.post(f"/api/friends/{accounts.ids['admin']}/accept")
    assert resp.status_code == 200, resp.get_json()


def test_songs_without_opening_the_app(accounts, bob, service, monkeypatch):
    monkeypatch.setattr(db, "utcnow", lambda: datetime(2027, 1, 1, 11, tzinfo=UTC))
    monkeypatch.setattr(push, "_MAX_AGE", timedelta(days=1000))
    _befriend(accounts, bob)
    service.subscribe(bob)
    with db.write_session() as s:
        s.add(SongPick(user_id=accounts.ids["admin"], month="2027-01", artist="Tool", title="x"))
    push.run_round(NOON)
    service.take()
    push.run_hourly(NIGHT)
    push.run_round(NOON)
    assert service.take() == []
    push.run_hourly(NOON)
    push.run_round(NOON)
    push.run_hourly(NOON)
    push.run_round(NOON)
    assert [m["title"] for _, m, _ in service.take()] == ["Die Songs des Monats Januar sind da"]
    # Nobody looked for the admin, who has no device.
    with db.session() as s:
        songs = s.exec(select(Notification.user_id).where(Notification.month.is_not(None))).all()
    assert songs == [accounts.ids["bob"]]


# ── Answers of the push service ───────────────────────────────────────────────


@pytest.mark.parametrize("status", [404, 410])
def test_forgets_ended_subscriptions(accounts, bob, service, status):
    service.subscribe(bob)
    service.answers = [push.Answer(status)]
    share(accounts)
    push.run_round(NOON)
    assert len(service.take()) == 1
    assert bob.get(URL).get_json()["endpoint"] is None
    assert push._retries == []


def test_repeats_only_for_the_device_that_failed(accounts, bob, service):
    service.subscribe(bob)
    second = service.subscribe(accounts.login("bob"), "b")
    share(accounts)
    service.answers = [push.Answer(201), push.Answer(429, "600")]
    push.run_round(NOON)
    failed = service.take()[1]
    push.run_round(NOON + timedelta(minutes=9))
    assert service.take() == []
    push.run_round(NOON + timedelta(minutes=10))
    [again] = service.take()
    assert again[0] == failed[0] and again[2]["Topic"] == failed[2]["Topic"]
    assert {failed[0]} <= {FCM + "a", second.endpoint}
    assert push._retries == []


def test_gives_up(accounts, bob, service):
    service.subscribe(bob)
    share(accounts)
    service.answers = [push.Answer(s) for s in (0, 503, 500, 502, 500)]
    for i in range(10):
        push.run_round(NOON + timedelta(hours=i))
    assert len(service.take()) == 4
    assert bob.get(URL).get_json()["endpoint"]


def test_does_not_repeat_what_is_refused(accounts, bob, service, caplog):
    device = service.subscribe(bob)
    share(accounts)
    service.answers = [push.Answer(403)]
    push.run_round(NOON)
    assert push._retries == []
    assert "fcm.googleapis.com answered 403" in caplog.text
    assert device.endpoint not in caplog.text


@pytest.mark.parametrize(
    ("value", "minutes"),
    [("", 1), ("5", 1), ("120", 2), ("999999999999", 60), ("-5", 1), ("Unsinn", 1), ("²", 1),
     ("Sun, 10 Jan 2027 12:10:00 GMT", 10), ("Sun, 10 Jan 2027 11:00:00 GMT", 1)],
)  # fmt: skip
def test_retry_after(value, minutes):
    now = datetime(2027, 1, 10, 12, tzinfo=UTC)
    assert push._retry_delay(push.Answer(429, value), 0, now) == timedelta(minutes=minutes)


# ── Test message ──────────────────────────────────────────────────────────────


def test_test_message(accounts, bob, service):
    assert bob.post(f"{URL}/test").status_code == 409
    service.subscribe(bob)
    service.subscribe(accounts.login("bob"), "b")
    assert bob.post(f"{URL}/test").status_code == 200
    [(url, msg, _)] = service.take()  # only this device
    assert (url, msg["type"]) == (FCM + "a", "test")
    service.answers = [push.Answer(500)]
    assert bob.post(f"{URL}/test").status_code == 502
    service.answers = [push.Answer(410)]
    assert bob.post(f"{URL}/test").status_code == 409
    service.subscribe(bob)
    assert [bob.post(f"{URL}/test").status_code for _ in range(3)] == [200, 200, 429]


# ── Thread & files ────────────────────────────────────────────────────────────


def test_where_it_starts(monkeypatch):
    monkeypatch.setattr(push, "_run", lambda: None)
    monkeypatch.setattr(push, "_thread", None)
    monkeypatch.delenv("KP_DEBUG", raising=False)
    monkeypatch.delenv("WERKZEUG_RUN_MAIN", raising=False)
    assert push.start(main.app) is False  # KP_TESTING
    monkeypatch.setenv("KP_TESTING", "0")
    assert push.start(main.app, script=True) is False  # parent of the reloader
    assert push.start(main.app) is True
    assert push.start(main.app) is False


def test_the_thread_sends_when_woken_and_survives_errors(monkeypatch, caplog):
    rounds, stop = [], threading.Event()

    def run_round(now):
        rounds.append(now)
        if len(rounds) == 2:
            stop.set()
        raise RuntimeError("geheim")

    monkeypatch.setattr(push, "_stop", stop)
    monkeypatch.setattr(push, "_POLL", 0.01)
    monkeypatch.setattr(push, "run_round", run_round)
    push._run()
    assert len(rounds) == 2
    assert "RuntimeError" in caplog.text and "geheim" not in caplog.text


def test_the_badge_needs_no_login(client, accounts):
    data = client.get("/static/badge-96x96.png").data
    assert data.startswith(b"\x89PNG")
    assert base64.b64encode(data)


def test_the_target_survives_the_login(client, accounts):
    resp = client.get("/?notification=abc")
    assert resp.location == "/login?next=/?notification%3Dabc"
    data = {"username": "admin", "password": "ein-gutes-passwort", "next": "/?notification=abc"}
    assert client.post("/login", data=data).location == "/?notification=abc"


def test_session_class_is_the_one_listened_to():
    assert db.session().__class__ is Session
