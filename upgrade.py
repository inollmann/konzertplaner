"""Database schema and data upgrade, run at every start.

`init_db` brings a database of any older version up to date: from 0.3.0 (no
accounts), 0.4.0 (owners and shares) or the JSON files used before that. A
non-empty SQLite database in an old schema is copied first.
"""

import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from sqlalchemy import delete, or_, update
from sqlmodel import Session, SQLModel, select

import catalogue
import db
import geocoding
from concert import Artist, Event, Festival, Tour, Venue
from models import (
    ArtistFollow,
    ArtistRow,
    EventMember,
    EventRow,
    EventShare,
    EventTag,
    Image,
    KvRow,
    User,
    UserKv,
    VenueRow,
    add_missing_columns,
)
from validation import clean_tags

# ── Paths (read-only migration sources) ──────────────────────────────────────

DATA_FILE = db.BASE_DIR / "data" / "events.json"
LEGACY_FILE = db.BASE_DIR / "data" / "tours.json"
CAT_FILE = db.BASE_DIR / "data" / "catalogue.json"
POSTER_DIR = db.BASE_DIR / "static" / "posters"
LOGO_DIR = db.BASE_DIR / "static" / "logos"
FESTIVAL_LOGO_DIR = db.BASE_DIR / "static" / "festival-logos"

_EXT_MIME = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
}


# ── Auto-migration from JSON + on-disk images ─────────────────────────────────


def _mime_from_ext(filename: str) -> str:
    return _EXT_MIME.get(Path(filename).suffix[1:].lower(), "application/octet-stream")


def _migrate_image_file(filename: str, dir_path: Path, kind: str, s: Session) -> str | None:
    """Read an image file from disk, insert into images table, return UUID."""
    file_path = dir_path / filename
    if not file_path.exists():
        return None
    data = file_path.read_bytes()
    mime = _mime_from_ext(filename)
    img = Image(kind=kind, mime=mime, filename=filename, data=data)
    s.add(img)
    return str(img.id)


def _legacy_event_row(ev: Event) -> EventRow:
    """Row in the pre-0.4.0 layout (tags inside `attrs`), which
    `_upgrade` then converts like any other old row."""
    row = db.event_to_row(ev)
    if isinstance(ev, Festival):
        row.attrs["tags"] = ev.tags
    elif isinstance(ev, Tour):
        for stored, concert in zip(row.attrs["concerts"], ev.concerts, strict=True):
            stored["tags"] = concert.tags
    return row


def _auto_migrate():
    """If DB tables are empty and JSON files exist, migrate data into the DB."""
    migrated = False
    with db.session() as s:
        if (
            s.exec(select(EventRow)).first() is not None
            or s.exec(select(ArtistRow)).first() is not None
        ):
            return  # DB already has data

        # Migrate events
        events_path = (
            DATA_FILE if DATA_FILE.exists() else (LEGACY_FILE if LEGACY_FILE.exists() else None)
        )
        if events_path:
            with open(events_path, encoding="utf-8") as f:
                raw = json.load(f)
            for ev_dict in raw:
                ev = Event.from_dict(ev_dict)
                # Replace image filenames with DB image UUIDs
                if ev.poster:
                    ev.poster = _migrate_image_file(ev.poster, POSTER_DIR, "poster", s)
                if isinstance(ev, Festival) and ev.logo:
                    ev.logo = _migrate_image_file(ev.logo, FESTIVAL_LOGO_DIR, "festival-logo", s)
                s.add(_legacy_event_row(ev))
            migrated = True

        # Migrate catalogue
        if CAT_FILE.exists():
            with open(CAT_FILE, encoding="utf-8") as f:
                raw = json.load(f)
            for a_dict in raw.get("artists", []):
                a = Artist.from_dict(a_dict)
                if a.logo:
                    a.logo = _migrate_image_file(a.logo, LOGO_DIR, "logo", s)
                if a.photo:
                    a.photo = _migrate_image_file(a.photo, LOGO_DIR, "photo", s)
                row = db.artist_to_row(a)
                row.followed = bool(a.followed)
                s.add(row)
            for v_dict in raw.get("venues", []):
                v = Venue.from_dict(v_dict)
                s.add(db.venue_to_row(v))
            migrated = True

        if migrated:
            s.commit()
            print("[db] Auto-migrated data from JSON files into the database")


def _warn_if_empty_default_db():
    """Log a hint when the default SQLite DB is empty.

    An upgrade from a previous PostgreSQL-based install silently starts with a
    fresh, empty SQLite file (PostgreSQL is only used when DATABASE_URL is set).
    Point the operator at the migration script instead of failing silently.
    """
    if "DATABASE_URL" in os.environ:
        return  # Explicit database configured — nothing to hint about.
    with db.session() as s:
        if s.exec(select(EventRow)).first() is not None:
            return
        if s.exec(select(ArtistRow)).first() is not None:
            return
    print(
        "[db] Hinweis: Die Standard-SQLite-Datenbank ist leer. Falls zuvor "
        "PostgreSQL genutzt wurde, lassen sich die Daten mit "
        "`uv run python scripts/migrate_pg_to_sqlite.py --source <pg-url> "
        "--target data/konzertplaner.db` übernehmen."
    )


# ── Backup ────────────────────────────────────────────────────────────────────


def _backup_before_upgrade() -> None:
    """Copy a non-empty, file-based SQLite database in an older schema to
    `<name>-vor-0.5.0.db`. An existing copy is kept; a failure aborts the start."""
    path = db.engine.url.database
    if db.engine.dialect.name != "sqlite" or not path or path == ":memory:":
        return
    source = Path(path)
    if not source.exists():
        return
    target = source.with_name(f"{source.stem}-vor-0.5.0.db")
    with closing(sqlite3.connect(source)) as src:
        tables = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "events" not in tables or "event_members" in tables:
            return
        content = tables & {"events", "artists", "venues", "images", "kv", "user_kv"}
        empty = not any(src.execute(f"SELECT 1 FROM {t} LIMIT 1").fetchone() for t in content)
        if empty and "users" in tables:  # more than the automatic admin account?
            empty = src.execute("SELECT count(*) FROM users").fetchone()[0] < 2
        if empty:
            return
        if target.exists():
            print(f"[db] Sicherung {target} ist bereits vorhanden und bleibt unverändert")
            return
        # Write under a temporary name so that a partial copy never counts.
        partial = target.with_name(target.name + ".tmp")
        partial.unlink(missing_ok=True)
        with closing(sqlite3.connect(partial)) as dst:
            src.backup(dst)
        partial.rename(target)
    print(f"[db] Sicherung vor dem Upgrade angelegt: {target}")


# ── Upgrade ───────────────────────────────────────────────────────────────────

_PERSONAL_KV_KEYS = ("ratings", "notifications", "location", "venueCache")


def _upgrade() -> None:
    """Bring schema and data up to date in one transaction. Each step removes
    what it converted, so re-running it on every start is harmless."""
    with db.write_session() as s:
        SQLModel.metadata.create_all(s.connection())
        add_missing_columns(s.connection())
        admin_id = db.first_admin(s).id
        s.flush()
        _split_names(s)
        s.execute(update(Image).where(Image.owner_id.is_(None)).values(owner_id=admin_id))
        _adopt_shared_state(s, admin_id)
        _adopt_events(s, admin_id)
        _adopt_venue_cache(s)


def _split_names(s: Session) -> None:
    """0.4.0 had one display name. "Admin" was the default, not a real name."""
    for user in s.exec(select(User).where(User.name != "")).all():
        if not user.first_name and not user.last_name and user.name.casefold() != "admin":
            first, _, last = user.name.strip().partition(" ")
            user.first_name, user.last_name = first[:40], last.strip()[:40].strip()
        user.name = ""


def _adopt_shared_state(s: Session, admin_id: str) -> None:
    """Before 0.4.0, followed artists and client state existed only once."""
    for artist_id in s.exec(select(ArtistRow.id).where(ArtistRow.followed)).all():
        s.merge(ArtistFollow(artist_id=artist_id, user_id=admin_id))
    s.execute(update(ArtistRow).where(ArtistRow.followed).values(followed=False))
    for row in s.exec(select(KvRow).where(KvRow.key.in_(_PERSONAL_KV_KEYS))).all():
        if not s.get(UserKv, (admin_id, row.key)):
            s.add(UserKv(user_id=admin_id, key=row.key, value=row.value))
        s.delete(row)
    # Cache of the former update check.
    s.execute(delete(KvRow).where(KvRow.key == "repo-update"))


def _adopt_events(s: Session, admin_id: str) -> None:
    """Turn owners and shares (0.4.0) into members. Events without anybody (older
    versions) go to the first admin. Every event passes through here once."""
    has_member = select(EventMember.event_id).where(EventMember.event_id == EventRow.id).exists()
    rows = s.exec(
        select(EventRow)
        .where(or_(EventRow.owner_id.is_not(None), ~has_member))
        .order_by(EventRow.created_at, EventRow.id)
    ).all()
    accounts = set(s.exec(select(User.id)))
    names = catalogue.load_names(s)
    for row in rows:
        owner_id = row.owner_id if row.owner_id in accounts else admin_id
        _move_tags(s, row, owner_id)
        shared_with = s.exec(select(EventShare.user_id).where(EventShare.event_id == row.id)).all()
        members = [owner_id, *(u for u in shared_with if u in accounts and u != owner_id)]
        # Only one person could read the comment so far: keep it personal.
        note = row.comment if len(members) == 1 else ""
        if note:
            row.comment = ""
            db.bump_revision(row)  # an open page must not write it back
        for i, uid in enumerate(members):
            if not s.get(EventMember, (row.id, uid)):
                s.add(
                    EventMember(
                        event_id=row.id,
                        user_id=uid,
                        added_by=owner_id,
                        # The former owner is listed first.
                        created_at=db.as_utc(row.created_at) if i == 0 else db.utcnow(),
                        note=note,
                    )
                )
        row.owner_id = None
        # Only adds missing names to the catalogue, the event stays as it is.
        catalogue.map_event_names(db.row_to_event(row), names.artist, names.venue)
    catalogue.save_added(s, names)
    s.execute(delete(EventShare))


def _adopt_venue_cache(s: Session) -> None:
    """Coordinates used to be looked up by every browser and stored per account as
    {"venue|city": {"lat", "lon"}}. Take them over for venues nobody has searched
    or placed yet.

    Nominatim answers with 7 decimals, a marker placed by hand has the full
    precision of a float. That tells corrections from search results; they win
    over all search results, and the newest one over older ones.
    """
    s.flush()
    # Cities are simply searched again: a wrong one could not be corrected.
    s.execute(delete(UserKv).where(UserKv.key == "cityCache"))
    rows = s.exec(
        select(UserKv).where(UserKv.key == "venueCache").order_by(UserKv.updated_at, UserKv.user_id)
    ).all()
    if not rows:
        return
    names = catalogue.load_names(s)
    best: dict = {}  # venue id → (manual, coordinates)
    for row in rows:
        for key, value in (row.value if isinstance(row.value, dict) else {}).items():
            name, _, city = key.rpartition("|")
            entry = names.find_venue(name, city)
            value = value if isinstance(value, dict) else {}
            coords = geocoding.position(value.get("lat"), value.get("lon"))
            if entry and coords:
                manual = any(round(c, 7) != c for c in coords)
                if manual or not best.get(entry.id, (False,))[0]:
                    best[entry.id] = manual, coords
        s.delete(row)
    for venue_id, (manual, coords) in best.items():
        venue = s.get_one(VenueRow, venue_id)
        if not venue.geo_source and not venue.geo_searched_at:
            venue.lat, venue.lon = coords
            venue.geo_source = "manual" if manual else "search"


def _move_tags(s: Session, row: EventRow, user_id: str) -> None:
    """Before 0.4.0, tags were part of the event."""
    attrs = dict(row.attrs or {})
    tags = {"": attrs.pop("tags")} if "tags" in attrs else {}
    concerts = [dict(c) for c in attrs.get("concerts") or []]
    tags |= {c["id"]: c.pop("tags") for c in concerts if "tags" in c}
    if not tags:
        return
    if concerts:
        attrs["concerts"] = concerts
    row.attrs = attrs
    for concert_id, value in tags.items():
        if cleaned := clean_tags(value):
            s.merge(EventTag(event_id=row.id, user_id=user_id, concert_id=concert_id, tags=cleaned))


# ── Init ──────────────────────────────────────────────────────────────────────


def init_db() -> None:
    _backup_before_upgrade()
    _upgrade()
    if os.environ.get("KP_TESTING") != "1":
        _auto_migrate()
        _upgrade()  # the rows just imported from JSON, if any
        _warn_if_empty_default_db()
