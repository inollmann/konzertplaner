"""Database layer for Konzertplaner (SQLite by default, PostgreSQL optional, via SQLModel).

Replaces the former JSON-file persistence (data/events.json, data/catalogue.json)
and on-disk image storage (static/posters/, static/logos/, static/festival-logos/).
On first boot, if the DB is empty and JSON files exist, data is auto-migrated.
"""

import json
import os
import secrets
import sqlite3
import uuid
from collections import defaultdict
from collections.abc import Iterable, Iterator
from contextlib import closing, contextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import and_, delete, func, or_, update
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, SQLModel, create_engine, select

from concert import Artist, Concert, Event, Festival, Tour, Venue
from models import (
    AppSecretRow,
    ArtistFollow,
    ArtistRow,
    EventRow,
    EventShare,
    EventTag,
    Image,
    KvRow,
    User,
    UserInvite,
    UserKv,
    UserSession,
    VenueRow,
    add_missing_columns,
)
from validation import (
    ApiError,
    clean_tags,
    event_from_payload,
)

# ── Engine ────────────────────────────────────────────────────────────────────

BASE_DIR = Path(__file__).parent

# Default to a local SQLite file so the app runs without a database server.
# PostgreSQL stays fully supported: set DATABASE_URL (e.g. in Docker) to a
# `postgresql+psycopg://...` URL and the engine below adapts automatically.
DATABASE_URL = os.environ.get(
    "DATABASE_URL",
    f"sqlite:///{(BASE_DIR / 'data' / 'konzertplaner.db').as_posix()}",
)


def _make_engine(url: str):
    """Create a SQLAlchemy engine, adapting to SQLite vs. server databases.

    SQLite needs `check_same_thread=False` because Flask serves requests from
    multiple threads sharing one connection pool, and WAL mode so readers do
    not block the single writer. For file-backed SQLite URLs the parent
    directory is created if missing.
    """
    if url.startswith("sqlite"):
        # Ensure the parent directory of a file-backed SQLite DB exists.
        prefix = "sqlite:///"
        if url.startswith(prefix):
            db_path = url[len(prefix) :]
            if db_path and db_path != ":memory:":
                Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        eng = create_engine(
            url,
            echo=False,
            pool_pre_ping=True,
            connect_args={"check_same_thread": False},
        )

        from sqlalchemy import event

        @event.listens_for(eng, "connect")
        def _set_sqlite_pragma(dbapi_connection, _connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

        return eng

    return create_engine(url, echo=False, pool_pre_ping=True)


engine = _make_engine(DATABASE_URL)


def session() -> Session:
    return Session(engine, expire_on_commit=False)


@contextmanager
def write_session() -> Iterator[Session]:
    """A session for read-check-write sequences, committed on success.

    SQLite takes the write lock up front, so nothing can change between a check
    (access, revision, free username) and the write that depends on it. On
    PostgreSQL the affected rows are locked with `with_for_update` instead.
    """
    with session() as s:
        if s.connection().dialect.name == "sqlite":
            s.connection().exec_driver_sql("BEGIN IMMEDIATE")
        yield s
        s.commit()


# ── Paths (read-only migration sources) ──────────────────────────────────────

DATA_FILE = BASE_DIR / "data" / "events.json"
LEGACY_FILE = BASE_DIR / "data" / "tours.json"
CAT_FILE = BASE_DIR / "data" / "catalogue.json"
POSTER_DIR = BASE_DIR / "static" / "posters"
LOGO_DIR = BASE_DIR / "static" / "logos"
FESTIVAL_LOGO_DIR = BASE_DIR / "static" / "festival-logos"


# ── Helpers ───────────────────────────────────────────────────────────────────


def _parse_date(s: str | None) -> date | None:
    if not s:
        return None
    try:
        return date.fromisoformat(s)
    except (ValueError, TypeError):
        return None


def _img_id_to_uuid(s: str | None) -> uuid.UUID | None:
    if not s:
        return None
    try:
        return uuid.UUID(s)
    except ValueError:
        return None


def _str_to_uuid(s: str | None) -> uuid.UUID | None:
    if not s:
        return None
    try:
        return uuid.UUID(s)
    except ValueError:
        return None


_EXT_MIME = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
}


def _mime_from_ext(filename: str) -> str:
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    return _EXT_MIME.get(ext, "application/octet-stream")


# ── Mappers: domain ↔ DB rows ─────────────────────────────────────────────────


def row_to_event(row: EventRow, tags: dict[str, list] | None = None) -> Event:
    """Build the domain object. `tags` maps concert ids ("" = festival) to the
    tags of the requesting account; they are not part of the stored event."""
    tags = tags or {}
    poster_str = str(row.poster_id) if row.poster_id else None
    if row.event_type == "festival":
        attrs = row.attrs or {}
        fest = Festival(
            name=row.name,
            city=row.city or "",
            venue=row.venue or "",
            date=row.start_date.isoformat() if row.start_date else "",
            end_date=row.end_date.isoformat() if row.end_date else None,
            time=attrs.get("time"),
            price=attrs.get("price"),
            ticket_link=attrs.get("ticket_link"),
            bands_to_watch=attrs.get("bands_to_watch", []),
            tags=tags.get("", []),
            poster=poster_str,
            logo=str(row.logo_id) if row.logo_id else None,
            comment=row.comment,
        )
        fest.id = row.id
        return fest
    else:
        attrs = row.attrs or {}
        artist = attrs.get("artist", [])
        if isinstance(artist, str):
            artist = [artist]
        tour = Tour(
            artist=artist,
            support=attrs.get("support", []),
            tour_name=attrs.get("tour_name", "Tour"),
            poster=poster_str,
            comment=row.comment,
        )
        tour.id = row.id
        tour.concerts = [
            Concert.from_dict({**c, "tags": tags.get(c["id"], [])})
            for c in attrs.get("concerts", [])
        ]
        return tour


def event_to_row(event: Event) -> EventRow:
    """Map to a row. Tags are personal and therefore left out (`event_tags`)."""
    if isinstance(event, Festival):
        attrs = {
            "time": event.time,
            "price": event.price,
            "ticket_link": event.ticket_link,
            "bands_to_watch": event.bands_to_watch,
        }
        return EventRow(
            id=event.id,
            event_type="festival",
            name=event.name,
            city=event.city or None,
            venue=event.venue or None,
            start_date=_parse_date(event.date),
            end_date=_parse_date(event.end_date),
            poster_id=_img_id_to_uuid(event.poster),
            logo_id=_img_id_to_uuid(event.logo),
            comment=event.comment,
            attrs=attrs,
        )
    elif isinstance(event, Tour):
        attrs = {
            "artist": event.artist,
            "support": event.support,
            "tour_name": event.tour_name,
            "concerts": [
                {k: v for k, v in c.to_dict().items() if k != "tags"} for c in event.concerts
            ],
        }
        concert_dates = [c.date for c in event.concerts if c.date]
        start_str = min(concert_dates) if concert_dates else None
        end_dates = [c.end_date or c.date for c in event.concerts if c.date]
        end_str = max(end_dates) if end_dates else None
        return EventRow(
            id=event.id,
            event_type="tour",
            name=event.name,
            city=None,
            venue=None,
            start_date=_parse_date(start_str),
            end_date=_parse_date(end_str),
            poster_id=_img_id_to_uuid(event.poster),
            logo_id=None,
            comment=event.comment,
            attrs=attrs,
        )
    else:
        raise ValueError(f"Unknown event type: {type(event)}")


def row_to_artist(row: ArtistRow, followed: bool = False) -> Artist:
    a = Artist(
        name=row.name,
        logo=str(row.logo_id) if row.logo_id else None,
        photo=str(row.photo_id) if row.photo_id else None,
        followed=followed,
        eventim_name=row.eventim_name,
        eventim_id=row.eventim_id,
        logo_mono=str(row.logo_mono_id) if row.logo_mono_id else None,
    )
    a.id = str(row.id)
    return a


def artist_to_row(artist: Artist) -> ArtistRow:
    return ArtistRow(
        id=uuid.UUID(artist.id) if artist.id else uuid.uuid4(),
        name=artist.name,
        logo_id=_img_id_to_uuid(artist.logo),
        photo_id=_img_id_to_uuid(artist.photo),
        logo_mono_id=_img_id_to_uuid(artist.logo_mono),
        eventim_name=artist.eventim_name,
        eventim_id=artist.eventim_id,
    )


def row_to_venue(row: VenueRow) -> Venue:
    v = Venue(name=row.name, city=row.city)
    v.id = str(row.id)
    return v


def venue_to_row(venue: Venue) -> VenueRow:
    return VenueRow(
        id=uuid.UUID(venue.id) if venue.id else uuid.uuid4(),
        name=venue.name,
        city=venue.city,
    )


# ── CRUD: events ──────────────────────────────────────────────────────────────
# Every function takes the requesting account. `_load_events` is the only place
# that reads events for an account, so access rules live in one query.

NOT_FOUND = "Event nicht gefunden"


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _load_events(
    s: Session, user_id: str, eid: str | None = None, lock: bool = False
) -> list[Event]:
    """Events visible to `user_id` (owned or shared), with their tags and `meta`."""
    query = (
        select(EventRow, EventShare.can_edit, User.name)
        .outerjoin(
            EventShare, and_(EventShare.event_id == EventRow.id, EventShare.user_id == user_id)
        )
        .outerjoin(User, User.id == EventRow.owner_id)
        .where(or_(EventRow.owner_id == user_id, EventShare.user_id == user_id))
        .order_by(EventRow.created_at, EventRow.id)
    )
    tag_query = select(EventTag).where(EventTag.user_id == user_id)
    share_query = (
        select(EventShare, User.name)
        .join(User, User.id == EventShare.user_id)
        .join(EventRow, EventRow.id == EventShare.event_id)
        .where(EventRow.owner_id == user_id)
        .order_by(User.name, User.id)
    )
    if eid is not None:
        query = query.where(EventRow.id == eid)
        tag_query = tag_query.where(EventTag.event_id == eid)
        share_query = share_query.where(EventShare.event_id == eid)
    if lock:
        query = query.with_for_update(of=EventRow)  # no-op on SQLite
    rows = s.exec(query).all()

    tags: dict[str, dict[str, list]] = defaultdict(dict)
    for tag in s.exec(tag_query):
        tags[tag.event_id][tag.concert_id] = tag.tags
    shares: dict[str, list[dict]] = defaultdict(list)
    for share, name in s.exec(share_query):
        shares[share.event_id].append(
            {"user_id": share.user_id, "name": name, "can_edit": share.can_edit}
        )

    events = []
    for row, can_edit, owner_name in rows:
        ev = row_to_event(row, tags[row.id])
        is_owner = row.owner_id == user_id
        ev.meta = {
            "owner": {"id": row.owner_id, "name": owner_name or ""},
            "access": "owner" if is_owner else "edit" if can_edit else "view",
            "rev": row.updated_at.replace(tzinfo=None).isoformat(timespec="microseconds"),
        }
        if is_owner:
            ev.meta["shares"] = shares[row.id]
        events.append(ev)
    return events


def _require_event(s: Session, eid: str, user_id: str, *allowed: str) -> Event:
    """Lock and return the event: 404 if invisible, 403 without `allowed` access."""
    found = _load_events(s, user_id, eid, lock=True)
    if not found:
        raise ApiError(404, NOT_FOUND)
    if allowed and found[0].meta["access"] not in allowed:
        raise ApiError(403, "Keine Berechtigung für dieses Event")
    return found[0]


def _reload_event(s: Session, eid: str, user_id: str) -> Event:
    s.flush()
    s.expire_all()
    return _load_events(s, user_id, eid)[0]


def _save_tags(s: Session, ev: Event, user_id: str) -> None:
    """Store the tags on `ev` as those of `user_id`, and drop everybody's tags
    of concerts that no longer exist."""
    current = {"": ev.tags} if isinstance(ev, Festival) else {c.id: c.tags for c in ev.concerts}  # type: ignore[attr-defined]
    s.execute(
        delete(EventTag).where(
            EventTag.event_id == ev.id,
            or_(EventTag.user_id == user_id, EventTag.concert_id.not_in(list(current))),
        )
    )
    s.add_all(
        EventTag(event_id=ev.id, user_id=user_id, concert_id=cid, tags=tags)
        for cid, tags in current.items()
        if tags
    )


def _delete_events(s: Session, event_ids: Iterable[str]) -> None:
    ids = list(event_ids)
    s.execute(delete(EventTag).where(EventTag.event_id.in_(ids)))
    s.execute(delete(EventShare).where(EventShare.event_id.in_(ids)))
    s.execute(delete(EventRow).where(EventRow.id.in_(ids)))


def list_events(user_id: str) -> list[Event]:
    with session() as s:
        return _load_events(s, user_id)


def get_event(eid: str, user_id: str) -> Event | None:
    with session() as s:
        found = _load_events(s, user_id, eid)
        return found[0] if found else None


def create_event(data: dict, user_id: str) -> Event:
    """Create an event owned by `user_id`. The id is always generated here."""
    ev = event_from_payload(data)
    with write_session() as s:
        _require_images(s, user_id, _event_images(ev))
        row = event_to_row(ev)
        row.owner_id = user_id
        s.add(row)
        _save_tags(s, ev, user_id)
        return _reload_event(s, ev.id, user_id)


def update_event(eid: str, user_id: str, data: dict) -> Event:
    """Apply a (partial) update. The owner never changes. If `data` contains a
    `rev` that is no longer current, nothing is written (409)."""
    with write_session() as s:
        ev = _require_event(s, eid, user_id, "owner", "edit")
        if data.get("rev") is not None and data["rev"] != ev.meta["rev"]:
            raise ApiError(409, "Das Event wurde inzwischen geändert. Bitte neu laden.")
        old_images = _event_images(ev)
        ev = event_from_payload(data, ev)
        # Images already on the event may have been uploaded by somebody else.
        _require_images(s, user_id, _event_images(ev) - old_images)
        new = event_to_row(ev)
        row = s.get_one(EventRow, eid)
        for col in (
            "event_type",
            "name",
            "city",
            "venue",
            "start_date",
            "end_date",
            "poster_id",
            "logo_id",
            "comment",
            "attrs",
        ):
            setattr(row, col, getattr(new, col))
        # Strictly increasing, because it serves as the revision.
        row.updated_at = max(datetime.now(UTC), _as_utc(row.updated_at) + timedelta(microseconds=1))
        _save_tags(s, ev, user_id)
        return _reload_event(s, eid, user_id)


def delete_event(eid: str, user_id: str) -> None:
    with write_session() as s:
        _require_event(s, eid, user_id, "owner")
        _delete_events(s, [eid])


def set_event_tags(eid: str, user_id: str, concert_id: str | None, tags: list[str]) -> Event:
    """Set the account's own tags of one concert (None = festival)."""
    with write_session() as s:
        ev = _require_event(s, eid, user_id)
        target: Any = ev if isinstance(ev, Festival) and concert_id is None else None
        if isinstance(ev, Tour):
            target = next((c for c in ev.concerts if c.id == concert_id), None)
        if target is None:
            raise ApiError(400, "Konzert nicht gefunden")
        target.tags = tags
        _save_tags(s, ev, user_id)
        return _reload_event(s, eid, user_id)


def set_event_shares(eid: str, user_id: str, shares: dict[str, bool]) -> Event:
    """Replace all shares of an owned event; `shares` maps user ids to can_edit."""
    with write_session() as s:
        ev = _require_event(s, eid, user_id, "owner")
        # A disabled account may stay on the list but cannot be added.
        allowed = {share["user_id"] for share in ev.meta["shares"]}
        allowed |= set(s.exec(select(User.id).where(User.disabled.is_(False))))
        if user_id in shares or not shares.keys() <= allowed:
            raise ApiError(400, "Unbekanntes Konto")
        s.execute(delete(EventShare).where(EventShare.event_id == eid))
        s.execute(
            delete(EventTag).where(
                EventTag.event_id == eid, EventTag.user_id.not_in([user_id, *shares])
            )
        )
        s.add_all(
            EventShare(event_id=eid, user_id=uid, can_edit=edit) for uid, edit in shares.items()
        )
        return _reload_event(s, eid, user_id)


def leave_event(eid: str, user_id: str) -> None:
    """Give up access to an event somebody else shared with `user_id`."""
    with write_session() as s:
        if _require_event(s, eid, user_id).meta["access"] == "owner":
            raise ApiError(400, "Das eigene Event kann nicht verlassen werden")
        for model in (EventShare, EventTag):
            s.execute(delete(model).where(model.event_id == eid, model.user_id == user_id))


# ── CRUD: artists ────────────────────────────────────────────────────────────


def _artist_query(user_id: str):
    return select(ArtistRow, ArtistFollow.user_id).outerjoin(
        ArtistFollow, and_(ArtistFollow.artist_id == ArtistRow.id, ArtistFollow.user_id == user_id)
    )


def list_artists(user_id: str) -> list[Artist]:
    """The shared catalogue; `followed` is that of `user_id`."""
    with session() as s:
        rows = s.exec(_artist_query(user_id)).all()
        return [row_to_artist(row, follower is not None) for row, follower in rows]


def get_artist(aid: str, user_id: str) -> Artist | None:
    uid = _str_to_uuid(aid)
    if not uid:
        return None
    with session() as s:
        found = s.exec(_artist_query(user_id).where(ArtistRow.id == uid)).first()
        return row_to_artist(found[0], found[1] is not None) if found else None


def upsert_artist(artist: Artist, user_id: str) -> Artist:
    row = artist_to_row(artist)
    with write_session() as s:
        existing = s.get(ArtistRow, row.id)
        old_images = _artist_images(existing) if existing else set()
        _require_images(s, user_id, _artist_images(row) - old_images)
        if existing:
            for col in (
                "name",
                "logo_id",
                "photo_id",
                "logo_mono_id",
                "eventim_name",
                "eventim_id",
            ):
                setattr(existing, col, getattr(row, col))
            existing.updated_at = datetime.now(UTC)
        else:
            s.add(row)
        follow = s.get(ArtistFollow, (row.id, user_id))
        if artist.followed and not follow:
            s.add(ArtistFollow(artist_id=row.id, user_id=user_id))
        elif follow and not artist.followed:
            s.delete(follow)
    return artist


def delete_artist_db(aid: str) -> bool:
    uid = _str_to_uuid(aid)
    if not uid:
        return False
    with write_session() as s:
        s.execute(delete(ArtistFollow).where(ArtistFollow.artist_id == uid))
        return s.execute(delete(ArtistRow).where(ArtistRow.id == uid)).rowcount > 0


# ── CRUD: venues ─────────────────────────────────────────────────────────────


def list_venues() -> list[Venue]:
    with session() as s:
        rows = s.exec(select(VenueRow)).all()
        return [row_to_venue(r) for r in rows]


def get_venue(vid: str) -> Venue | None:
    with session() as s:
        uid = _str_to_uuid(vid)
        if not uid:
            return None
        row = s.get(VenueRow, uid)
        return row_to_venue(row) if row else None


def upsert_venue(venue: Venue) -> Venue:
    row = venue_to_row(venue)
    with session() as s:
        existing = s.get(VenueRow, row.id)
        if existing:
            existing.name = row.name
            existing.city = row.city
        else:
            s.add(row)
        s.commit()
    return venue


def delete_venue_db(vid: str) -> bool:
    with session() as s:
        uid = _str_to_uuid(vid)
        if not uid:
            return False
        row = s.get(VenueRow, uid)
        if row:
            s.delete(row)
            s.commit()
            return True
        return False


# ── CRUD: images ─────────────────────────────────────────────────────────────


def _event_images(ev: Event) -> set[str]:
    return {i for i in (ev.poster, getattr(ev, "logo", None)) if i}


def _artist_images(row: ArtistRow) -> set[str]:
    return {str(i) for i in (row.logo_id, row.photo_id, row.logo_mono_id) if i}


def _readable_image(s: Session, uid: uuid.UUID, user_id: str) -> Image | None:
    """The image if `user_id` uploaded it, or it is used in the artist catalogue
    or in an event visible to the account."""
    shared = select(EventShare.event_id).where(EventShare.user_id == user_id)
    in_event = (
        select(EventRow.id)
        .where(
            or_(EventRow.poster_id == uid, EventRow.logo_id == uid),
            or_(EventRow.owner_id == user_id, EventRow.id.in_(shared)),
        )
        .exists()
    )
    return s.exec(
        select(Image).where(
            Image.id == uid, or_(Image.owner_id == user_id, _in_catalogue(uid), in_event)
        )
    ).first()


def _in_catalogue(image_id):
    return (
        select(ArtistRow.id)
        .where(
            or_(
                ArtistRow.logo_id == image_id,
                ArtistRow.photo_id == image_id,
                ArtistRow.logo_mono_id == image_id,
            )
        )
        .exists()
    )


def _require_images(s: Session, user_id: str, image_ids: Iterable[str]) -> None:
    """Refuse references to images the account cannot read itself."""
    for image_id in image_ids:
        if not _readable_image(s, uuid.UUID(image_id), user_id):
            raise ApiError(400, "Unbekanntes Bild")


def create_image(
    data: bytes, kind: str, mime: str, filename: str | None = None, owner_id: str | None = None
) -> str:
    img = Image(kind=kind, mime=mime, filename=filename, data=data, owner_id=owner_id)
    with session() as s:
        s.add(img)
        s.commit()
    return str(img.id)


def get_image(img_id: str, user_id: str) -> Image | None:
    uid = _str_to_uuid(img_id)
    if not uid:
        return None
    with session() as s:
        return _readable_image(s, uid, user_id)


# ── CRUD: key-value stores ────────────────────────────────────────────────────


def get_user_kv(user_id: str, key: str) -> Any:
    """Return the account's value for `key`, or None when unset."""
    with session() as s:
        row = s.get(UserKv, (user_id, key))
        return row.value if row else None


def set_user_kv(user_id: str, key: str, value: Any) -> None:
    with write_session() as s:
        s.merge(UserKv(user_id=user_id, key=key, value=value, updated_at=datetime.now(UTC)))


def get_kv(key: str, default: Any = None) -> Any:
    """Server-side cache: the stored value for `key`, or `default` (None when unset) if
    the row does not exist. Value shape is opaque (dict, list, scalar)."""
    with session() as s:
        row = s.get(KvRow, key)
        if row is None:
            return default
        return row.value


def set_kv(key: str, value: Any) -> None:
    """Upsert `value` under `key`, bumping `updated_at`."""
    with session() as s:
        row = s.get(KvRow, key)
        if row is None:
            s.add(KvRow(key=key, value=value))
        else:
            row.value = value
            row.updated_at = datetime.now(UTC)
        s.commit()


# ── CRUD: accounts ────────────────────────────────────────────────────────────

SESSION_LIFETIME = timedelta(days=365)
INVITE_LIFETIME = timedelta(days=7)


def _first_admin(s: Session) -> User | None:
    return s.exec(select(User).where(User.is_admin).order_by(User.created_at, User.id)).first()


def _ensure_first_admin(s: Session) -> User:
    admin = _first_admin(s)
    if admin is None:
        admin = User(username="admin", name="Admin", is_admin=True)
        s.add(admin)
        s.flush()
    return admin


def ensure_first_admin() -> User:
    with write_session() as s:
        return _ensure_first_admin(s)


def any_password_set() -> bool:
    with session() as s:
        return s.exec(select(User.id).where(User.password_hash.is_not(None))).first() is not None


def get_secret_text(name: str) -> str | None:
    with session() as s:
        row = s.get(AppSecretRow, name)
        return row.value if row else None


def reset_first_admin(password_hash: str, fingerprint_name: str, fingerprint: str) -> None:
    """Set the first admin's password, end all its sessions and remember which
    configured password this was done for."""
    with write_session() as s:
        admin = _ensure_first_admin(s)
        _set_password(s, admin, password_hash)
        admin.disabled = False
        s.merge(AppSecretRow(name=fingerprint_name, value=fingerprint))


def get_user(user_id: str) -> User | None:
    with session() as s:
        return s.get(User, user_id)


def find_user(username: str) -> User | None:
    with session() as s:
        return s.exec(select(User).where(User.username == username)).first()


def list_directory(user_id: str) -> list[User]:
    """All other active accounts."""
    with session() as s:
        query = select(User).where(User.id != user_id, User.disabled.is_(False))
        return list(s.exec(query.order_by(User.name, User.id)))


def list_users() -> list[tuple[User, datetime | None, int]]:
    """All accounts with the time they were last seen and their event count."""
    with session() as s:
        seen = dict(
            s.exec(
                select(UserSession.user_id, func.max(UserSession.last_seen)).group_by(
                    UserSession.user_id
                )
            ).all()
        )
        events = dict(
            s.exec(select(EventRow.owner_id, func.count()).group_by(EventRow.owner_id)).all()
        )
        users = s.exec(select(User).order_by(User.created_at, User.id)).all()
        return [(u, seen.get(u.id), events.get(u.id, 0)) for u in users]


def _require_free_username(s: Session, username: str, user_id: str | None = None) -> None:
    taken = s.exec(select(User.id).where(User.username == username)).first()
    if taken and taken != user_id:
        raise ApiError(400, "Der Benutzername ist bereits vergeben.")


def update_account(user_id: str, name: str | None = None, username: str | None = None) -> User:
    with write_session() as s:
        user = s.get_one(User, user_id)
        if name is not None:
            user.name = name
        if username is not None:
            _require_free_username(s, username, user_id)
            user.username = username
        return user


def _set_password(
    s: Session, user: User, password_hash: str, keep_session: str | None = None
) -> None:
    """Change the password, ending other sessions and pending reset links."""
    user.password_hash = password_hash
    s.execute(
        delete(UserSession).where(
            UserSession.user_id == user.id, UserSession.id != (keep_session or "")
        )
    )
    s.execute(delete(UserInvite).where(UserInvite.user_id == user.id))


def set_password(user_id: str, password_hash: str, keep_session: str | None = None) -> None:
    with write_session() as s:
        _set_password(s, s.get_one(User, user_id), password_hash, keep_session)


def _require_manageable(s: Session, user_id: str, acting_id: str) -> User:
    user = s.get(User, user_id)
    if not user:
        raise ApiError(404, "Konto nicht gefunden")
    first = _first_admin(s)
    if user.id == acting_id or (first and user.id == first.id):
        raise ApiError(400, "Dieses Konto kann nicht gesperrt oder gelöscht werden.")
    return user


def set_user_disabled(user_id: str, disabled: bool, acting_id: str) -> User:
    with write_session() as s:
        user = _require_manageable(s, user_id, acting_id)
        user.disabled = disabled
        s.execute(delete(UserSession).where(UserSession.user_id == user_id))
        s.execute(delete(UserInvite).where(UserInvite.user_id == user_id))
        return user


def delete_user(user_id: str, acting_id: str) -> None:
    """Delete an account with everything it owns. Images still used elsewhere
    stay and are handed over to whoever uses them."""
    with write_session() as s:
        user = _require_manageable(s, user_id, acting_id)
        _delete_events(s, s.exec(select(EventRow.id).where(EventRow.owner_id == user_id)).all())
        for model in (EventShare, EventTag, ArtistFollow, UserKv, UserSession, UserInvite):
            s.execute(delete(model).where(model.user_id == user_id))

        admin = _ensure_first_admin(s)
        for image_id in s.exec(select(Image.id).where(Image.owner_id == user_id)).all():
            new_owner = s.exec(
                select(EventRow.owner_id).where(
                    or_(EventRow.poster_id == image_id, EventRow.logo_id == image_id)
                )
            ).first()
            if not new_owner and s.exec(select(_in_catalogue(image_id))).one():
                new_owner = admin.id
            if new_owner:
                s.execute(update(Image).where(Image.id == image_id).values(owner_id=new_owner))
            else:
                s.execute(delete(Image).where(Image.id == image_id))
        s.delete(user)


# ── CRUD: login sessions ──────────────────────────────────────────────────────


def _session_cutoff() -> datetime:
    return datetime.now(UTC) - SESSION_LIFETIME


def create_user_session(user_id: str, token_hash: str, user_agent: str) -> None:
    with write_session() as s:
        s.execute(delete(UserSession).where(UserSession.last_seen < _session_cutoff()))
        s.add(UserSession(user_id=user_id, token_hash=token_hash, user_agent=user_agent[:200]))


def resolve_user_session(token_hash: str) -> tuple[User, UserSession] | None:
    """The active account behind a session token. Records the visit, but writes
    at most once per hour."""
    with session() as s:
        found = s.exec(
            select(User, UserSession)
            .join(UserSession, UserSession.user_id == User.id)
            .where(
                UserSession.token_hash == token_hash,
                UserSession.last_seen >= _session_cutoff(),
                User.disabled.is_(False),
            )
        ).first()
        if not found:
            return None
        user, login = found
        now = datetime.now(UTC)
        if _as_utc(login.last_seen) < now - timedelta(hours=1):
            # An UPDATE by id: must not resurrect a session deleted meanwhile.
            s.execute(update(UserSession).where(UserSession.id == login.id).values(last_seen=now))
            s.commit()
        return user, login


def list_user_sessions(user_id: str) -> list[UserSession]:
    with session() as s:
        return list(
            s.exec(
                select(UserSession)
                .where(UserSession.user_id == user_id, UserSession.last_seen >= _session_cutoff())
                .order_by(UserSession.last_seen.desc())
            )
        )


def delete_user_session(user_id: str, session_id: str) -> bool:
    with write_session() as s:
        result = s.execute(
            delete(UserSession).where(UserSession.id == session_id, UserSession.user_id == user_id)
        )
        return result.rowcount > 0


def delete_session_by_token(token_hash: str) -> None:
    with write_session() as s:
        s.execute(delete(UserSession).where(UserSession.token_hash == token_hash))


# ── CRUD: account invites & password resets ───────────────────────────────────


def create_user_invite(token_hash: str, user_id: str | None = None) -> UserInvite:
    """Invite link for a new account, or a reset link for `user_id`."""
    with write_session() as s:
        s.execute(delete(UserInvite).where(UserInvite.expires_at <= datetime.now(UTC)))
        if user_id is not None:
            user = s.get(User, user_id)
            if not user:
                raise ApiError(404, "Konto nicht gefunden")
            if user.disabled:
                raise ApiError(400, "Das Konto ist gesperrt.")
            s.execute(delete(UserInvite).where(UserInvite.user_id == user_id))
        invite = UserInvite(
            token_hash=token_hash, user_id=user_id, expires_at=datetime.now(UTC) + INVITE_LIFETIME
        )
        s.add(invite)
        return invite


def list_user_invites() -> list[UserInvite]:
    """Open invites for new accounts (password resets are not listed)."""
    with session() as s:
        return list(
            s.exec(
                select(UserInvite)
                .where(UserInvite.user_id.is_(None), UserInvite.expires_at > datetime.now(UTC))
                .order_by(UserInvite.created_at)
            )
        )


def delete_user_invite(invite_id: str) -> bool:
    with write_session() as s:
        return s.execute(delete(UserInvite).where(UserInvite.id == invite_id)).rowcount > 0


def _find_invite(s: Session, token_hash: str) -> tuple[UserInvite, User | None] | None:
    invite = s.exec(
        select(UserInvite).where(
            UserInvite.token_hash == token_hash, UserInvite.expires_at > datetime.now(UTC)
        )
    ).first()
    if not invite:
        return None
    if invite.user_id is None:
        return invite, None
    user = s.get(User, invite.user_id)
    return (invite, user) if user and not user.disabled else None


def get_user_invite(token_hash: str) -> tuple[UserInvite, User | None] | None:
    """The open invite, with the account in case of a password reset."""
    with session() as s:
        return _find_invite(s, token_hash)


def redeem_user_invite(
    token_hash: str, password_hash: str, username: str = "", name: str = ""
) -> User | None:
    """Use up an invite: create the account or reset the password. None if the
    invite is not valid (any more); it stays usable if the username is taken."""
    with write_session() as s:
        found = _find_invite(s, token_hash)
        if not found:
            return None
        invite, user = found
        if s.execute(delete(UserInvite).where(UserInvite.id == invite.id)).rowcount != 1:
            return None  # redeemed concurrently
        if user:
            _set_password(s, user, password_hash)
        else:
            _require_free_username(s, username)
            user = User(username=username, name=name, password_hash=password_hash)
            s.add(user)
        return user


# ── App secrets (never exposed through the API) ───────────────────────────────


def get_or_create_secret(name: str) -> bytes:
    """Return the random 32-byte secret `name`, creating it on first use."""
    with session() as s:
        row = s.get(AppSecretRow, name)
        if row is None:
            row = AppSecretRow(name=name, value=secrets.token_hex(32))
            s.add(row)
            try:
                s.commit()
            except IntegrityError:
                # Another process created it in the meantime: use that one.
                s.rollback()
                row = s.exec(select(AppSecretRow).where(AppSecretRow.name == name)).one()
        return bytes.fromhex(row.value)


# ── Auto-migration from JSON + on-disk images ─────────────────────────────────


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
    `_adopt_legacy_data` then converts like any other old row."""
    row = event_to_row(ev)
    if isinstance(ev, Festival):
        row.attrs["tags"] = ev.tags
    elif isinstance(ev, Tour):
        for stored, concert in zip(row.attrs["concerts"], ev.concerts, strict=True):
            stored["tags"] = concert.tags
    return row


def _auto_migrate():
    """If DB tables are empty and JSON files exist, migrate data into the DB."""
    migrated = False
    with session() as s:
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
                row = artist_to_row(a)
                row.followed = bool(a.followed)
                s.add(row)
            for v_dict in raw.get("venues", []):
                v = Venue.from_dict(v_dict)
                s.add(venue_to_row(v))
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
    with session() as s:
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


# ── Upgrade from versions without accounts (< 0.4.0) ──────────────────────────

_PERSONAL_KV_KEYS = ("ratings", "notifications", "location", "venueCache")


def _backup_before_upgrade() -> None:
    """Copy a non-empty, file-based SQLite database in the old schema to
    `<name>-vor-0.4.0.db`. An existing copy is kept; a failure aborts the start."""
    path = engine.url.database
    if engine.dialect.name != "sqlite" or not path or path == ":memory:":
        return
    source = Path(path)
    if not source.exists():
        return
    target = source.with_name(f"{source.stem}-vor-0.4.0.db")
    with closing(sqlite3.connect(source)) as src:
        tables = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "events" not in tables:
            return
        if "owner_id" in {r[1] for r in src.execute("PRAGMA table_info(events)")}:
            return
        content = tables & {"events", "artists", "venues", "images", "kv"}
        if not any(src.execute(f"SELECT 1 FROM {t} LIMIT 1").fetchone() for t in content):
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


def _adopt_legacy_data() -> None:
    """Hand data without an owner to the first admin and move personal state out
    of the shared tables. Each step removes what it moved, so re-running it on
    every start is harmless."""
    with write_session() as s:
        add_missing_columns(s.connection())
        admin_id = _ensure_first_admin(s).id
        s.execute(update(EventRow).where(EventRow.owner_id.is_(None)).values(owner_id=admin_id))
        s.execute(update(Image).where(Image.owner_id.is_(None)).values(owner_id=admin_id))

        for eid, owner_id, attrs in s.exec(
            select(EventRow.id, EventRow.owner_id, EventRow.attrs)
        ).all():
            attrs = dict(attrs or {})
            tags = {"": attrs.pop("tags")} if "tags" in attrs else {}
            concerts = [dict(c) for c in attrs.get("concerts") or []]
            tags |= {c["id"]: c.pop("tags") for c in concerts if "tags" in c}
            if not tags:
                continue
            if concerts:
                attrs["concerts"] = concerts
            # A Core update: keeps `updated_at`, the revision.
            s.execute(update(EventRow).where(EventRow.id == eid).values(attrs=attrs))
            for concert_id, value in tags.items():
                if cleaned := clean_tags(value):
                    s.merge(
                        EventTag(
                            event_id=eid, user_id=owner_id, concert_id=concert_id, tags=cleaned
                        )
                    )

        for artist_id in s.exec(select(ArtistRow.id).where(ArtistRow.followed)).all():
            s.merge(ArtistFollow(artist_id=artist_id, user_id=admin_id))
        s.execute(update(ArtistRow).where(ArtistRow.followed).values(followed=False))

        for row in s.exec(select(KvRow).where(KvRow.key.in_(_PERSONAL_KV_KEYS))).all():
            if not s.get(UserKv, (admin_id, row.key)):
                s.add(UserKv(user_id=admin_id, key=row.key, value=row.value))
            s.delete(row)


# ── Init ──────────────────────────────────────────────────────────────────────


def init_db():
    _backup_before_upgrade()
    SQLModel.metadata.create_all(engine)
    _adopt_legacy_data()
    if os.environ.get("KP_TESTING") != "1":
        _auto_migrate()
        _adopt_legacy_data()  # the rows just imported from JSON, if any
        _warn_if_empty_default_db()
