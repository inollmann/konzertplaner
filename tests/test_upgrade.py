"""Upgrade of databases from 0.3.0 and 0.4.0, backup and migration script."""

import json
import sqlite3
import subprocess
import sys
import uuid
from contextlib import closing
from datetime import date
from pathlib import Path

import pytest
from sqlalchemy import JSON, Boolean, Date, DateTime, Float, Integer, LargeBinary, Uuid
from sqlmodel import SQLModel, UTCDateTime, select

import auth
import db
import events
import main
import upgrade
from models import EventMember, EventRow, EventShare, EventTag, KvRow, User, UserKv, VenueRow

PASSWORD = "ein-gutes-passwort"

# ── Old databases ─────────────────────────────────────────────────────────────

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
SCHEMA_0_4_0 = """
ALTER TABLE images ADD COLUMN owner_id VARCHAR;
ALTER TABLE events ADD COLUMN owner_id VARCHAR;
CREATE TABLE users (id VARCHAR NOT NULL, username VARCHAR NOT NULL, name VARCHAR NOT NULL,
    password_hash VARCHAR, is_admin BOOLEAN NOT NULL, disabled BOOLEAN NOT NULL,
    created_at DATETIME NOT NULL, PRIMARY KEY (id), UNIQUE (username));
CREATE TABLE user_sessions (id VARCHAR NOT NULL, token_hash VARCHAR NOT NULL,
    user_id VARCHAR NOT NULL, user_agent VARCHAR NOT NULL, created_at DATETIME NOT NULL,
    last_seen DATETIME NOT NULL, PRIMARY KEY (id), UNIQUE (token_hash));
CREATE TABLE user_invites (id VARCHAR NOT NULL, token_hash VARCHAR NOT NULL, user_id VARCHAR,
    created_at DATETIME NOT NULL, expires_at DATETIME NOT NULL, PRIMARY KEY (id),
    UNIQUE (token_hash));
CREATE TABLE event_shares (event_id VARCHAR NOT NULL, user_id VARCHAR NOT NULL,
    can_edit BOOLEAN NOT NULL, PRIMARY KEY (event_id, user_id));
CREATE TABLE event_tags (event_id VARCHAR NOT NULL, user_id VARCHAR NOT NULL,
    concert_id VARCHAR NOT NULL, tags JSON, PRIMARY KEY (event_id, user_id, concert_id));
CREATE TABLE artist_follows (artist_id CHAR(32) NOT NULL, user_id VARCHAR NOT NULL,
    PRIMARY KEY (artist_id, user_id));
CREATE TABLE user_kv (user_id VARCHAR NOT NULL, "key" VARCHAR NOT NULL, value JSON,
    updated_at DATETIME NOT NULL, PRIMARY KEY (user_id, "key"));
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
            c.execute("INSERT INTO kv VALUES (?, ?, ?)", (key, json.dumps({key: {"x": 1}}), NOW))


def build_0_4_0(path):
    """admin owns e1, shared with bob and eve (disabled); bob owns e2 alone."""
    build_old_db(path)
    with closing(sqlite3.connect(path)) as c, c:
        c.executescript(SCHEMA_0_4_0)
        c.execute("DELETE FROM kv WHERE key = 'ratings'")
        c.execute("UPDATE artists SET followed = 0")
        c.execute("UPDATE images SET owner_id = 'admin'")
        hashed = auth.generate_password_hash(PASSWORD)
        for uid, name, disabled in (
            ("admin", "Admin", 0),
            ("bob", "Bob van Dyk", 0),
            ("eve", "Eve", 1),
        ):
            c.execute(
                "INSERT INTO users VALUES (?,?,?,?,?,?,?)",
                (uid, uid, name, hashed, uid == "admin", disabled, NOW),
            )
        c.execute(
            "INSERT INTO user_sessions VALUES ('s', ?, 'bob', '', ?, ?)",
            (auth.hash_token("bobs-token"), "2099-01-01 00:00:00.0", "2099-01-01 00:00:00.0"),
        )
        for eid, owner in (("e1", "admin"), ("e2", "bob")):
            attrs = json.loads(
                c.execute("SELECT attrs FROM events WHERE id = ?", (eid,)).fetchone()[0]
            )
            attrs.pop("tags", None)
            for concert in attrs.get("concerts", []):
                concert.pop("tags")
            c.execute(
                "UPDATE events SET owner_id = ?, attrs = ? WHERE id = ?",
                (owner, json.dumps(attrs), eid),
            )
        for uid, can_edit in (("bob", 0), ("eve", 1), ("geloescht", 1)):
            c.execute("INSERT INTO event_shares VALUES ('e1', ?, ?)", (uid, can_edit))
        for eid, uid, concert, tags in (
            ("e1", "admin", "c1", ["tickets"]),
            ("e1", "bob", "c1", ["watchlist"]),
            ("e2", "bob", "", ["watchlist"]),
        ):
            c.execute(
                "INSERT INTO event_tags VALUES (?,?,?,?)", (eid, uid, concert, json.dumps(tags))
            )
        c.execute("INSERT INTO artist_follows VALUES (?, 'bob')", (ARTIST_ID.hex,))
        c.execute(
            "INSERT INTO user_kv VALUES ('bob', 'ratings', '{\"e1\": {\"Band\": 7}}', ?)", (NOW,)
        )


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
    assert (tour["comment"], tour["note"], tour["poster"]) == ("", "k", str(IMAGE_ID))
    assert len(tour["members"]) == 1
    assert (fest["name"], fest["tags"], fest["bands_to_watch"]) == ("Fest", ["watchlist"], ["X"])
    assert client.get(f"/api/img/{IMAGE_ID}").data == b"PNG"
    assert client.get("/api/kv/ratings").get_json() == {"ratings": {"x": 1}}


# ── Upgrade ───────────────────────────────────────────────────────────────────


def test_upgrade_from_0_3_0(old_db):
    build_old_db(old_db)
    backup = old_db.with_name("konzertplaner-vor-0.5.0.db")

    for _ in range(2):  # the second run must not change anything
        upgrade.init_db()
        auth.configure_auth(main.app, PASSWORD)
        client = main.app.test_client()
        client.post("/login", data={"username": "admin", "password": PASSWORD})
        check_upgraded(client)
        assert client.get("/api/artists").get_json()[0]["followed"] is True
        assert [a["name"] for a in client.get("/api/artists").get_json()] == ["Band", "Op", "X"]
        assert len(client.get("/api/venues-catalogue").get_json()) == 1

    with db.session() as s:
        assert "tags" not in json.dumps([r.attrs for r in s.exec(select(EventRow))])
        assert len(s.exec(select(EventTag)).all()) == 2
        assert len(s.exec(select(User)).all()) == 1
        assert s.exec(select(KvRow)).all() == []

    # Changes made after the upgrade survive the next start.
    client.put(f"/api/artists/{ARTIST_ID}", json={"followed": False})
    client.put("/api/events/e2/tags", json={"concert_id": None, "tags": []})
    client.put("/api/kv/ratings", json={"neu": {"Band": 1}})
    client.put("/api/events/e2", json={"comment": "für alle"})
    client.put("/api/events/e2/note", json={"note": "geändert"})
    saved = backup.read_bytes()
    upgrade.init_db()
    assert client.get("/api/artists").get_json()[0]["followed"] is False
    fest = client.get("/api/events").get_json()[1]
    assert (fest["tags"], fest["comment"], fest["note"]) == ([], "für alle", "geändert")
    assert client.get("/api/kv/ratings").get_json() == {"neu": {"Band": 1}}

    # The backup is the complete, untouched old database.
    assert backup.read_bytes() == saved
    with closing(sqlite3.connect(backup)) as c:
        assert "owner_id" not in {r[1] for r in c.execute("PRAGMA table_info(events)")}
        assert c.execute("SELECT count(*) FROM events").fetchone() == (2,)
        assert c.execute("SELECT followed FROM artists").fetchone() == (1,)
        assert c.execute("SELECT count(*) FROM kv").fetchone() == (2,)
        assert "altlast" in c.execute("SELECT attrs FROM events WHERE id='e1'").fetchone()[0]


def test_upgrade_from_0_4_0(old_db):
    build_0_4_0(old_db)
    before = old_db.read_bytes()
    for _ in range(2):
        upgrade.init_db()
        auth.configure_auth(main.app, None)
        bob = main.app.test_client()
        with bob.session_transaction() as sess:
            sess["token"] = "bobs-token"  # still logged in
        tour, fest = bob.get("/api/events").get_json()
        # Shared: everybody has equal rights now and the comment stays common.
        assert [m["id"] for m in tour["members"]] == ["admin", "bob", "eve"]
        assert [m["name"] for m in tour["members"]] == ["Admin", "Bob", "Eve"]
        assert (tour["comment"], tour["note"]) == ("k", "")
        assert [a["status"] for a in tour["concerts"][0]["attendees"]] == ["tickets", "watchlist"]
        # Not shared: the comment was only meant for this account.
        assert (fest["comment"], fest["note"], fest["tags"]) == ("", "k", ["watchlist"])
        assert bob.get("/api/kv/ratings").get_json() == {"e1": {"Band": 7}}
        assert bob.get("/api/artists").get_json()[0]["followed"] is True
        assert bob.get("/api/notifications").get_json() == []
    user = bob.get("/api/auth/status").get_json()["user"]
    assert (user["first_name"], user["last_name"]) == ("Bob", "van Dyk")
    assert user["profile_complete"]
    admin = db.get_user("admin")
    assert (admin.name, admin.first_name, admin.last_name) == ("", "", "")
    assert bob.put("/api/events/e1", json={"tour_name": "Neu"}).status_code == 200
    with db.session() as s:
        assert s.exec(select(EventShare)).all() == []
        assert set(s.exec(select(EventRow.owner_id))) == {None}
        assert len(s.exec(select(EventMember)).all()) == 4

    # An event with a single member later on keeps its common comment.
    bob.put("/api/events/e2", json={"comment": "neu"})
    upgrade.init_db()
    assert bob.get("/api/events").get_json()[1]["comment"] == "neu"
    backup = old_db.with_name("konzertplaner-vor-0.5.0.db")
    with closing(sqlite3.connect(backup)) as c, closing(sqlite3.connect(":memory:")) as old:
        old.deserialize(before)
        assert list(c.iterdump()) == list(old.iterdump())


def test_upgrade_moves_coordinates_to_the_venues(old_db):
    """From an old schema: new columns, venues without a catalogue entry yet."""
    build_0_4_0(old_db)
    cache = {"Arena|Berlin": {"lat": 52.4970123456, "lon": 13.4}, "Weg|Bonn": {"lat": 1, "lon": 2}}
    with closing(sqlite3.connect(old_db)) as c, c:
        c.execute("INSERT INTO kv VALUES ('venueCache', ?, ?)", (json.dumps(cache), NOW))
    for _ in range(2):
        upgrade.init_db()
        with db.session() as s:
            [venue] = s.exec(select(VenueRow)).all()
            assert (venue.name, venue.geo_source) == ("Arena", "manual")
            assert (venue.lat, venue.lon) == (52.4970123456, 13.4)
            assert not s.exec(select(UserKv).where(UserKv.key == "venueCache")).all()


def test_failed_upgrade_changes_nothing(old_db, monkeypatch):
    build_0_4_0(old_db)
    with closing(sqlite3.connect(old_db)) as c:
        before = list(c.iterdump())

    def fail(*_args):
        raise RuntimeError

    monkeypatch.setattr(upgrade.catalogue, "save_added", fail)
    with pytest.raises(RuntimeError):
        upgrade.init_db()
    with closing(sqlite3.connect(old_db)) as c:
        assert list(c.iterdump()) == before


def test_import_of_json_files(old_db, tmp_path, monkeypatch):
    """The oldest format, read once into an empty database."""
    fest = {
        "event_type": "festival",
        "id": "f",
        "name": "Fest",
        "comment": "k",
        "tags": ["tickets"],
    }
    (tmp_path / "events.json").write_text(json.dumps([fest]), "utf-8")
    monkeypatch.setattr(upgrade, "DATA_FILE", tmp_path / "events.json")
    monkeypatch.setattr(upgrade, "CAT_FILE", tmp_path / "fehlt.json")
    monkeypatch.setenv("KP_TESTING", "0")
    upgrade.init_db()
    (ev,) = events.list_events(db.find_user("admin").id)
    assert (ev.name, ev.tags, ev.comment, ev.meta["note"]) == ("Fest", ["tickets"], "", "k")


def test_no_backup_for_empty_or_new_database(old_db):
    upgrade.init_db()  # no file yet
    assert [p.name for p in old_db.parent.glob("*-vor-*")] == []
    db.engine.dispose()
    for p in old_db.parent.glob("konzertplaner.db*"):
        p.unlink()
    build_old_db(old_db, with_data=False)
    upgrade.init_db()
    assert [p.name for p in old_db.parent.glob("*-vor-*")] == []
    assert db.find_user("admin")


def test_existing_backup_is_not_overwritten(old_db):
    build_old_db(old_db)
    backup = old_db.with_name("konzertplaner-vor-0.5.0.db")
    backup.write_bytes(b"vorhanden")
    upgrade.init_db()
    assert backup.read_bytes() == b"vorhanden"


def test_failed_backup_aborts_the_upgrade(old_db):
    build_old_db(old_db)
    # A directory in place of the temporary file makes the copy fail.
    blocker = old_db.with_name("konzertplaner-vor-0.5.0.db.tmp")
    blocker.mkdir()
    with pytest.raises(OSError):
        upgrade.init_db()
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
    upgrade.init_db()
    check_upgraded(main.app.test_client() if not auth.auth_enabled(main.app) else None)
    assert run_migration(source, old_db).returncode == 1  # not empty any more
    assert run_migration(source, old_db, "--force").returncode == 0
    upgrade.init_db()
    check_upgraded(main.app.test_client())


def test_migration_script_leaves_a_refused_target_alone(old_db, tmp_path):
    """Otherwise the app would not notice that it still has to make a backup."""
    build_0_4_0(old_db)
    build_old_db(tmp_path / "alt.db")
    before = old_db.read_bytes()
    assert run_migration(tmp_path / "alt.db", old_db).returncode == 1
    assert old_db.read_bytes() == before


def test_migration_script_copies_accounts(old_db, tmp_path):
    """Into a target where the app already created its own admin account."""
    build_old_db(old_db)
    upgrade.init_db()
    admin = db.find_user("admin")
    invite = db.create_user_invite("hash")
    bob = db.redeem_user_invite(invite.token_hash, "x", username="bob", first_name="Bob")
    events.add_members("e1", admin.id, [bob.id])
    events.create_ticket_request("e2", admin.id, bob.id, None, "hallo")
    db.engine.dispose()

    target = tmp_path / "neu.db"
    other = db._make_engine(f"sqlite:///{target}")
    db.engine = other  # restored by the old_db fixture's monkeypatch
    upgrade.init_db()
    assert db.find_user("admin").id != admin.id
    result = run_migration(old_db, target)
    assert result.returncode == 0, result.stderr

    upgrade.init_db()
    assert {u.id for u, *_ in db.list_users()} == {admin.id, bob.id}
    (shared,) = events.list_events(bob.id)
    assert shared.id == "e1"
    assert [n["type"] for n in events.list_notifications(bob.id)] == ["ticket_request", "share"]
    assert len(events.list_events(admin.id)) == 2
    other.dispose()


def test_migration_script_converts_0_4_0(old_db, tmp_path):
    source = tmp_path / "alt.db"
    build_0_4_0(source)
    assert run_migration(source, old_db).returncode == 0
    upgrade.init_db()
    tour, fest = events.list_events("bob")
    assert [m["id"] for m in tour.meta["members"]] == ["admin", "bob", "eve"]
    assert (fest.comment, fest.meta["note"]) == ("", "k")


def test_migration_script_copies_every_table(old_db, tmp_path):
    """Including those added later: songs, watched tours, …"""
    upgrade.init_db()
    admin = db.find_user("admin")
    skipped = {"user_sessions", "app_secrets", "setlist_cache", "push_subscriptions"}
    tables = {t.name: t for t in SQLModel.metadata.sorted_tables if t.name not in skipped}

    def value(column):
        if column.name in ("user_id", "owner_id"):
            return admin.id
        for sql_type, make in (
            (Uuid, uuid.uuid4),
            ((DateTime, UTCDateTime), db.utcnow),
            (Date, date.today),
            (JSON, lambda: {"a": 1}),
            (LargeBinary, lambda: b"x"),
            ((Boolean, Integer, Float), lambda: 1),
        ):
            if isinstance(column.type, sql_type):
                return make()
        return "1"

    with db.engine.begin() as c:
        for name, table in tables.items():
            if name != "users":
                c.execute(table.insert().values({x.name: value(x) for x in table.columns}))

    def rows(path):
        with closing(sqlite3.connect(path)) as c:
            return {name: c.execute(f"SELECT * FROM {name}").fetchall() for name in tables}

    target = tmp_path / "neu.db"
    result = run_migration(old_db, target)
    assert result.returncode == 0, result.stderr
    before = rows(old_db)
    assert all(before.values())
    assert rows(target) == before
    # Again, with something in between: nothing twice.
    assert run_migration(old_db, target).returncode == 1
    assert run_migration(old_db, target, "--force").returncode == 0
    assert rows(target) == before
