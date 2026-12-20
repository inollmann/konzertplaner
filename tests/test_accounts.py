"""Accounts: management, invites, sessions, per-account state, KP_PASSWORD and
the upgrade of a database from before accounts existed."""

import json
import re
import sqlite3
import subprocess
import sys
import uuid
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import update
from sqlmodel import select

import auth
import db
import main
from models import AppSecretRow, EventRow, EventTag, User, UserInvite, UserSession

STATUS = "/api/auth/status"
PASSWORD = "ein-gutes-passwort"  # the one used by the `accounts` fixture


def is_logged_in(client):
    return client.get(STATUS).get_json()["authenticated"]


def join_form(**overrides):
    form = {"name": "Bob", "username": "bob", "password": PASSWORD, "password2": PASSWORD}
    return form | overrides


# ── Admin routes ──────────────────────────────────────────────────────────────


def test_admin_routes_refuse_normal_accounts(accounts):
    bob = accounts.join("bob")
    checked = 0
    for rule in main.app.url_map.iter_rules():
        if not rule.rule.startswith(("/api/users", "/api/invites")):
            continue
        for method in rule.methods - {"OPTIONS", "HEAD"}:
            url = re.sub(r"<[^>]+>", accounts.ids["admin"], rule.rule)
            resp = bob.open(url, method=method, json={"disabled": True})
            assert resp.status_code == 403, (method, url)
            assert resp.get_json()["error"]
            checked += 1
    assert checked == 7


def test_list_users(accounts):
    bob = accounts.join("bob")
    bob.post("/api/events", json={"event_type": "festival", "name": "F"})
    admin, other = accounts.admin.get("/api/users").get_json()
    assert set(other) == {
        "id",
        "username",
        "name",
        "is_admin",
        "disabled",
        "created_at",
        "last_seen",
        "event_count",
    }
    assert (admin["username"], admin["is_admin"], admin["event_count"]) == ("admin", True, 0)
    assert (other["username"], other["is_admin"], other["event_count"]) == ("bob", False, 1)
    assert datetime.fromisoformat(other["last_seen"]).tzinfo


def test_disabled_account_loses_access_immediately(accounts):
    bob = accounts.join("bob")
    url = f"/api/users/{accounts.ids['bob']}"
    assert accounts.admin.put(url, json={"disabled": True}).status_code == 200
    assert bob.get("/api/events").status_code == 401
    login = {"username": "bob", "password": PASSWORD}
    resp = main.app.test_client().post("/login", data=login)
    assert resp.status_code == 401
    assert "Benutzername oder Passwort falsch" in resp.text
    assert accounts.admin.post(url + "/reset").status_code == 400
    assert accounts.admin.get("/api/directory").get_json() == []

    assert accounts.admin.put(url, json={"disabled": False}).status_code == 200
    assert bob.get("/api/events").status_code == 401  # the old session stays ended
    assert main.app.test_client().post("/login", data=login).status_code == 303


def test_disabled_flag_alone_blocks_an_existing_session(accounts):
    bob = accounts.join("bob")
    with db.session() as s:
        s.execute(update(User).where(User.username == "bob").values(disabled=True))
        s.commit()
    assert bob.get("/api/events").status_code == 401


@pytest.mark.parametrize("body", [{}, {"disabled": "ja"}, {"disabled": None}, []])
def test_update_user_rejects_invalid_body(accounts, body):
    accounts.join("bob")
    resp = accounts.admin.put(f"/api/users/{accounts.ids['bob']}", json=body)
    assert resp.status_code == 400


def test_first_admin_and_own_account_are_protected(accounts):
    url = f"/api/users/{accounts.ids['admin']}"
    assert accounts.admin.put(url, json={"disabled": True}).status_code == 400
    assert accounts.admin.delete(url).status_code == 400

    second = accounts.join("second")
    with db.session() as s:
        s.execute(update(User).where(User.username == "second").values(is_admin=True))
        s.commit()
    assert second.delete(url).status_code == 400  # the first admin
    assert second.delete(f"/api/users/{accounts.ids['second']}").status_code == 400  # itself
    assert is_logged_in(accounts.admin)


def test_unknown_user_is_404(accounts):
    assert accounts.admin.delete("/api/users/x").status_code == 404
    assert accounts.admin.put("/api/users/x", json={"disabled": True}).status_code == 404
    assert accounts.admin.post("/api/users/x/reset").status_code == 404
    assert accounts.admin.delete("/api/invites/x").status_code == 404


# ── Invites & password reset ──────────────────────────────────────────────────


def test_invite_is_single_use(accounts):
    resp = accounts.admin.post("/api/invites")
    assert resp.status_code == 201
    invite = resp.get_json()
    assert set(invite) == {"id", "url", "expires_at"}
    (listed,) = accounts.admin.get("/api/invites").get_json()
    assert set(listed) == {"id", "created_at", "expires_at"}

    bob = main.app.test_client()
    page = bob.get(invite["url"])
    assert page.status_code == 200
    assert page.headers["Cache-Control"] == "no-store"
    assert page.headers["Referrer-Policy"] == "no-referrer"
    assert bob.post(invite["url"], data=join_form()).status_code == 303
    user = bob.get(STATUS).get_json()["user"]
    assert (user["username"], user["name"], user["is_admin"]) == ("bob", "Bob", False)

    assert accounts.admin.get("/api/invites").get_json() == []
    again = main.app.test_client()
    assert again.get(invite["url"]).status_code == 404
    assert again.post(invite["url"], data=join_form(username="eve")).status_code == 404
    assert db.find_user("eve") is None


def test_invite_expires_and_can_be_revoked(accounts):
    url = accounts.admin.post("/api/invites").get_json()["url"]
    with db.session() as s:
        s.execute(update(UserInvite).values(expires_at=datetime.now(UTC) - timedelta(seconds=1)))
        s.commit()
    assert main.app.test_client().post(url, data=join_form()).status_code == 404
    assert accounts.admin.get("/api/invites").get_json() == []

    invite = accounts.admin.post("/api/invites").get_json()
    assert accounts.admin.delete(f"/api/invites/{invite['id']}").status_code == 200
    assert main.app.test_client().post(invite["url"], data=join_form()).status_code == 404
    assert main.app.test_client().get("/join/unsinn").status_code == 404


@pytest.mark.parametrize(
    "overrides",
    [
        {"username": "admin"},
        {"username": "ADMIN"},
        {"username": "x"},
        {"username": "b ob"},
        {"username": "bäb"},
        {"name": ""},
        {"name": "x" * 61},
        {"password": "kurz", "password2": "kurz"},
        {"password": "x" * 201, "password2": "x" * 201},
        {"password2": "etwas-anderes"},
    ],
)
def test_invalid_join_keeps_the_invite(accounts, overrides):
    url = accounts.admin.post("/api/invites").get_json()["url"]
    client = main.app.test_client()
    resp = client.post(url, data=join_form(**overrides))
    assert resp.status_code == 400
    assert not is_logged_in(client)
    assert client.post(url, data=join_form()).status_code == 303


def test_join_switches_the_logged_in_account(accounts):
    bob = accounts.join("bob")
    old = bob.get_cookie("kp_session").value
    url = accounts.admin.post("/api/invites").get_json()["url"]
    assert bob.post(url, data=join_form(username="eve")).status_code == 303
    assert bob.get(STATUS).get_json()["user"]["username"] == "eve"
    stale = main.app.test_client()
    stale.set_cookie("kp_session", old)
    assert not is_logged_in(stale)


def test_password_reset(accounts):
    bob = accounts.join("bob")
    reset = f"/api/users/{accounts.ids['bob']}/reset"
    first = accounts.admin.post(reset).get_json()["url"]
    link = accounts.admin.post(reset).get_json()
    assert set(link) == {"url", "expires_at"}
    assert main.app.test_client().get(first).status_code == 404  # replaced
    assert accounts.admin.get("/api/invites").get_json() == []

    client = main.app.test_client()
    new = {"password": "neues-passwort", "password2": "neues-passwort", "username": "eve"}
    assert client.post(link["url"], data=new).status_code == 303
    assert client.get(STATUS).get_json()["user"]["username"] == "bob"
    assert not is_logged_in(bob)
    assert accounts.login("bob", "neues-passwort")
    assert client.post(link["url"], data=new).status_code == 404


def test_tokens_are_stored_hashed(accounts):
    token = accounts.admin.post("/api/invites").get_json()["url"].split("/")[-1]
    with accounts.admin.session_transaction() as sess:
        session_token = sess["token"]
    with db.session() as s:
        assert s.exec(select(UserInvite.token_hash)).one() == auth.hash_token(token)
        assert s.exec(select(UserSession.token_hash)).one() == auth.hash_token(session_token)


# ── Own account ───────────────────────────────────────────────────────────────


def test_update_own_account(accounts):
    bob = accounts.join("bob")
    resp = bob.put("/api/account", json={"name": " Robert ", "username": "Robert"})
    assert resp.status_code == 200
    assert (resp.get_json()["name"], resp.get_json()["username"]) == ("Robert", "robert")
    assert bob.put("/api/account", json={"username": "admin"}).status_code == 400
    assert bob.put("/api/account", json={"name": ""}).status_code == 400
    assert bob.put("/api/account", json={"is_admin": True}).get_json()["is_admin"] is False
    assert is_logged_in(accounts.login("robert"))


def test_change_password_ends_other_sessions(accounts):
    bob = accounts.join("bob")
    other = accounts.login("bob")
    new = "ganz-neues-passwort"
    url = "/api/account/password"
    assert bob.put(url, json={"current": "falsch", "new": new}).status_code == 400
    assert bob.put(url, json={"current": PASSWORD, "new": "kurz"}).status_code == 400
    assert is_logged_in(other)
    assert bob.put(url, json={"current": PASSWORD, "new": new}).status_code == 200
    assert is_logged_in(bob)
    assert not is_logged_in(other)
    assert accounts.login("bob", new)


def test_change_password_is_throttled(accounts):
    bob = accounts.join("bob")
    body = {"current": "falsch", "new": "ganz-neues-passwort"}
    for _ in range(auth.MAX_FAILURES_PER_IP):
        assert bob.put("/api/account/password", json=body).status_code == 400
    resp = bob.put("/api/account/password", json=body | {"current": PASSWORD})
    assert resp.status_code == 429
    assert int(resp.headers["Retry-After"]) > 0


def test_sessions(accounts):
    bob = accounts.join("bob")
    other = accounts.login("bob")
    sessions = bob.get("/api/account/sessions").get_json()
    assert set(sessions[0]) == {"id", "user_agent", "created_at", "last_seen", "current"}
    assert sorted(s["current"] for s in sessions) == [False, True]
    foreign = next(s["id"] for s in sessions if not s["current"])

    assert accounts.admin.delete(f"/api/account/sessions/{foreign}").status_code == 404
    assert is_logged_in(other)
    assert bob.delete(f"/api/account/sessions/{foreign}").status_code == 200
    assert not is_logged_in(other)
    assert is_logged_in(bob)


def test_session_expires_after_a_year_without_use(accounts):
    def set_last_seen(age):
        with db.session() as s:
            s.execute(update(UserSession).values(last_seen=datetime.now(UTC) - age))
            s.commit()

    set_last_seen(timedelta(days=364))
    assert is_logged_in(accounts.admin)  # and this visit renews it
    with db.session() as s:
        last_seen = s.exec(select(UserSession.last_seen)).one().replace(tzinfo=UTC)
        assert datetime.now(UTC) - last_seen < timedelta(minutes=1)
    set_last_seen(timedelta(days=366))
    assert not is_logged_in(accounts.admin)


def test_last_seen_is_written_at_most_hourly(accounts):
    before = datetime.now(UTC) - timedelta(minutes=50)
    with db.session() as s:
        s.execute(update(UserSession).values(last_seen=before))
        s.commit()
    assert is_logged_in(accounts.admin)
    with db.session() as s:
        assert s.exec(select(UserSession.last_seen)).one().replace(tzinfo=UTC) == before


# ── Per-account state ─────────────────────────────────────────────────────────


def test_kv_is_isolated(accounts):
    bob = accounts.join("bob")
    assert accounts.admin.put("/api/kv/ratings", json={"a": 1}).status_code == 200
    assert bob.get("/api/kv/ratings").status_code == 404
    bob.put("/api/kv/ratings", json={"b": 2})
    assert accounts.admin.get("/api/kv/ratings").get_json() == {"a": 1}
    assert bob.get("/api/kv/ratings").get_json() == {"b": 2}


def test_server_cache_is_not_reachable_through_kv(accounts):
    db.set_kv("repo-update", {"x": 1})
    assert accounts.admin.get("/api/kv/repo-update").status_code == 404
    accounts.admin.put("/api/kv/repo-update", json={"hostile": 1})
    assert db.get_kv("repo-update") == {"x": 1}
    assert accounts.admin.put("/api/kv/" + "x" * 65, json={}).status_code == 404


def test_follow_is_per_account_and_only_admins_delete(accounts):
    bob = accounts.join("bob")
    aid = bob.post("/api/artists", json={"name": "Band", "followed": True}).get_json()["id"]
    vid = bob.post("/api/venues-catalogue", json={"name": "Arena"}).get_json()["id"]

    def followed(client):
        return client.get("/api/artists").get_json()[0]["followed"]

    assert (followed(bob), followed(accounts.admin)) == (True, False)
    renamed = accounts.admin.put(f"/api/artists/{aid}", json={"name": "Band 2"}).get_json()
    assert (renamed["name"], renamed["followed"]) == ("Band 2", False)
    assert followed(bob)
    accounts.admin.put(f"/api/artists/{aid}", json={"followed": True})
    bob.put(f"/api/artists/{aid}", json={"followed": False})
    assert (followed(bob), followed(accounts.admin)) == (False, True)

    for url in (f"/api/artists/{aid}", f"/api/venues-catalogue/{vid}"):
        assert bob.delete(url).status_code == 403
        assert accounts.admin.delete(url).status_code == 200


# ── Local mode & KP_PASSWORD ──────────────────────────────────────────────────


def test_local_mode_hides_account_management(client):
    admin_id = client.get(STATUS).get_json()["user"]["id"]
    for method, url in (
        ("PUT", "/api/account"),
        ("PUT", "/api/account/password"),
        ("GET", "/api/account/sessions"),
        ("GET", "/api/users"),
        ("POST", f"/api/users/{admin_id}/reset"),
        ("POST", "/api/invites"),
    ):
        assert client.open(url, method=method, json={}).status_code == 400, url
    assert client.get("/api/directory").get_json() == []
    assert client.get("/join/x").status_code == 404


def test_removing_kp_password_never_opens_the_app(accounts):
    auth.configure_auth(main.app, None)
    assert auth.auth_enabled(main.app)
    assert main.app.test_client().get("/api/events").status_code == 401
    assert is_logged_in(accounts.admin)


def test_unchanged_kp_password_keeps_password_set_in_app(accounts):
    new = "in-der-app-gesetzt"
    body = {"current": PASSWORD, "new": new}
    assert accounts.admin.put("/api/account/password", json=body).status_code == 200
    auth.configure_auth(main.app, PASSWORD)
    assert is_logged_in(accounts.admin)
    assert accounts.login("admin", new)

    # A different value is the way back in, also after a rename.
    accounts.admin.put("/api/account", json={"username": "chef"})
    bob = accounts.join("bob")
    auth.configure_auth(main.app, "rettungs-passwort")
    assert not is_logged_in(accounts.admin)
    assert is_logged_in(bob)
    assert accounts.login("chef", "rettungs-passwort")
    assert len(db.list_users()) == 2


def test_kp_password_is_not_recoverable_by_a_fast_hash(accounts):
    with db.session() as s:
        stored = s.get(AppSecretRow, "kp_password_fingerprint").value
    assert stored.startswith("scrypt:")
    assert PASSWORD not in stored


# ── Upgrade from 0.3.0 ────────────────────────────────────────────────────────

OLD_SCHEMA = """
CREATE TABLE images (id CHAR(32) NOT NULL, kind VARCHAR NOT NULL, mime VARCHAR NOT NULL,
    filename VARCHAR, data BLOB NOT NULL, created_at DATETIME NOT NULL, PRIMARY KEY (id));
CREATE TABLE events (id VARCHAR NOT NULL, event_type VARCHAR NOT NULL, name VARCHAR NOT NULL,
    city VARCHAR, venue VARCHAR, start_date DATE, end_date DATE, poster_id CHAR(32),
    logo_id CHAR(32), comment VARCHAR NOT NULL, attrs JSON, created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL, PRIMARY KEY (id));
CREATE TABLE artists (id CHAR(32) NOT NULL, name VARCHAR NOT NULL, logo_id CHAR(32),
    photo_id CHAR(32), logo_mono_id CHAR(32), followed BOOLEAN NOT NULL, eventim_name VARCHAR,
    eventim_id VARCHAR, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
    PRIMARY KEY (id));
CREATE TABLE venues (id CHAR(32) NOT NULL, name VARCHAR NOT NULL, city VARCHAR NOT NULL,
    created_at DATETIME NOT NULL, PRIMARY KEY (id));
CREATE TABLE kv ("key" VARCHAR NOT NULL, value JSON, updated_at DATETIME NOT NULL,
    PRIMARY KEY ("key"));
CREATE TABLE app_secrets (name VARCHAR NOT NULL, value VARCHAR NOT NULL, PRIMARY KEY (name));
"""
NOW = "2026-01-02 03:04:05.000006"
IMAGE_ID, ARTIST_ID = uuid.uuid4(), uuid.uuid4()


def build_old_db(path, with_data=True):
    concert = {"date": "2026-09-01", "city": "Berlin", "venue": "Arena", "price": 30}
    tour = {
        "artist": ["Band"],
        "support": ["Op"],
        "tour_name": "T",
        "concerts": [
            {**concert, "id": "c1", "tags": ["tickets", "altlast"]},
            {**concert, "id": "c2", "tags": []},
        ],
    }
    fest = {"time": None, "price": 9, "bands_to_watch": ["X"], "tags": ["watchlist"]}
    with closing(sqlite3.connect(path)) as c, c:
        c.executescript(OLD_SCHEMA)
        c.execute("INSERT INTO app_secrets VALUES ('session', ?)", ("ab" * 32,))
        if not with_data:
            return
        c.execute(
            "INSERT INTO images VALUES (?, 'poster', 'image/png', 'p.png', ?, ?)",
            (IMAGE_ID.hex, b"PNG", NOW),
        )
        for eid, kind, name, poster, attrs in (
            ("e1", "tour", "Band", IMAGE_ID.hex, tour),
            ("e2", "festival", "Fest", None, fest),
        ):
            c.execute(
                "INSERT INTO events VALUES (?,?,?,NULL,NULL,'2026-09-01',NULL,?,NULL,'k',?,?,?)",
                (eid, kind, name, poster, json.dumps(attrs), NOW, NOW),
            )
        c.execute(
            "INSERT INTO artists VALUES (?, 'Band', NULL, NULL, NULL, 1, NULL, NULL, ?, ?)",
            (ARTIST_ID.hex, NOW, NOW),
        )
        for key in ("ratings", "repo-update"):
            c.execute("INSERT INTO kv VALUES (?, ?, ?)", (key, json.dumps({key: 1}), NOW))


@pytest.fixture
def old_db(tmp_path, monkeypatch):
    path = tmp_path / "konzertplaner.db"
    engine = db._make_engine(f"sqlite:///{path}")
    monkeypatch.setattr(db, "engine", engine)
    yield path
    engine.dispose()


def check_upgraded(client):
    tour, fest = client.get("/api/events").get_json()
    assert [c["tags"] for c in tour["concerts"]] == [["tickets"], []]
    assert tour["concerts"][0]["price"] == 30
    assert (tour["access"], tour["comment"], tour["poster"]) == ("owner", "k", str(IMAGE_ID))
    assert (fest["name"], fest["tags"], fest["bands_to_watch"]) == ("Fest", ["watchlist"], ["X"])
    assert client.get(f"/api/img/{IMAGE_ID}").data == b"PNG"
    assert client.get("/api/kv/ratings").get_json() == {"ratings": 1}


def test_upgrade_from_0_3_0(old_db):
    build_old_db(old_db)
    backup = old_db.with_name("konzertplaner-vor-0.4.0.db")

    for _ in range(2):  # the second run must not change anything
        db.init_db()
        auth.configure_auth(main.app, PASSWORD)
        client = main.app.test_client()
        client.post("/login", data={"username": "admin", "password": PASSWORD})
        check_upgraded(client)
        assert client.get("/api/artists").get_json()[0]["followed"] is True

    with db.session() as s:
        assert "tags" not in json.dumps([r.attrs for r in s.exec(select(EventRow))])
        assert len(s.exec(select(EventTag)).all()) == 2
        assert len(s.exec(select(User)).all()) == 1
    assert db.get_kv("ratings") is None
    assert db.get_kv("repo-update") == {"repo-update": 1}

    # Changes made after the upgrade survive the next start.
    client.put(f"/api/artists/{ARTIST_ID}", json={"followed": False})
    client.put("/api/events/e2/tags", json={"concert_id": None, "tags": []})
    client.put("/api/kv/ratings", json={"neu": 1})
    saved = backup.read_bytes()
    db.init_db()
    assert client.get("/api/artists").get_json()[0]["followed"] is False
    assert client.get("/api/events").get_json()[1]["tags"] == []
    assert client.get("/api/kv/ratings").get_json() == {"neu": 1}

    # The backup is the complete, untouched old database.
    assert backup.read_bytes() == saved
    with closing(sqlite3.connect(backup)) as c:
        assert "owner_id" not in {r[1] for r in c.execute("PRAGMA table_info(events)")}
        assert c.execute("SELECT count(*) FROM events").fetchone() == (2,)
        assert c.execute("SELECT followed FROM artists").fetchone() == (1,)
        assert c.execute("SELECT count(*) FROM kv").fetchone() == (2,)
        assert "altlast" in c.execute("SELECT attrs FROM events WHERE id='e1'").fetchone()[0]


def test_no_backup_for_empty_or_new_database(old_db):
    db.init_db()  # no file yet
    assert [p.name for p in old_db.parent.glob("*-vor-*")] == []
    db.engine.dispose()
    for p in old_db.parent.glob("konzertplaner.db*"):
        p.unlink()
    build_old_db(old_db, with_data=False)
    db.init_db()
    assert [p.name for p in old_db.parent.glob("*-vor-*")] == []
    assert db.find_user("admin")


def test_existing_backup_is_not_overwritten(old_db):
    build_old_db(old_db)
    backup = old_db.with_name("konzertplaner-vor-0.4.0.db")
    backup.write_bytes(b"vorhanden")
    db.init_db()
    assert backup.read_bytes() == b"vorhanden"


def test_failed_backup_aborts_the_upgrade(old_db):
    build_old_db(old_db)
    # A directory in place of the temporary file makes the copy fail.
    blocker = old_db.with_name("konzertplaner-vor-0.4.0.db.tmp")
    blocker.mkdir()
    with pytest.raises(OSError):
        db.init_db()
    with closing(sqlite3.connect(old_db)) as c:
        assert "owner_id" not in {r[1] for r in c.execute("PRAGMA table_info(events)")}
        assert not c.execute("SELECT 1 FROM sqlite_master WHERE name='users'").fetchone()


# ── Migration script ──────────────────────────────────────────────────────────


def run_migration(source, target, *args):
    script = Path(main.__file__).parent / "scripts" / "migrate_pg_to_sqlite.py"
    command = [sys.executable, str(script), "--source", f"sqlite:///{source}"]
    return subprocess.run(
        [*command, "--target", str(target), *args], capture_output=True, text=True, timeout=60
    )


def test_migration_script_accepts_old_source(old_db, tmp_path):
    source = tmp_path / "alt.db"
    build_old_db(source)
    result = run_migration(source, old_db)
    assert result.returncode == 0, result.stderr
    db.init_db()
    check_upgraded(main.app.test_client() if not auth.auth_enabled(main.app) else None)
    assert run_migration(source, old_db).returncode == 1  # not empty any more


def test_migration_script_copies_accounts(old_db, tmp_path):
    """Into a target where the app already created its own admin account."""
    build_old_db(old_db)
    db.init_db()
    admin = db.find_user("admin")
    invite = db.create_user_invite("hash")
    bob = db.redeem_user_invite(invite.token_hash, "x", "bob", "Bob")
    db.set_event_shares("e1", admin.id, {bob.id: True})
    db.engine.dispose()

    target = tmp_path / "neu.db"
    other = db._make_engine(f"sqlite:///{target}")
    db.engine = other  # restored by the old_db fixture's monkeypatch
    db.init_db()
    assert db.find_user("admin").id != admin.id
    result = run_migration(old_db, target)
    assert result.returncode == 0, result.stderr

    db.init_db()
    assert {u.id for u, _, _ in db.list_users()} == {admin.id, bob.id}
    (shared,) = db.list_events(bob.id)
    assert (shared.id, shared.meta["access"]) == ("e1", "edit")
    assert len(db.list_events(admin.id)) == 2
    other.dispose()
