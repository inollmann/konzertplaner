"""Database layer for Konzertplaner (SQLite by default, PostgreSQL optional, via SQLModel).

Engine, sessions, row mappers, images, per-account state and accounts. Built on
top of it: `catalogue.py` (artists, venues), `events.py` (events and everything
that depends on being a member of one) and `upgrade.py` (schema and data upgrade).
"""

import glob
import json
import os
import secrets
import shutil
import threading
import time
import uuid
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import and_, delete, func, or_, text, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlmodel import Session, create_engine, select

from concert import Artist, Concert, Event, Festival, Tour, Venue
from models import (
    AppSecretRow,
    ArtistRow,
    EventMember,
    EventRow,
    Friendship,
    Image,
    TicketFile,
    User,
    UserInvite,
    UserKv,
    UserSession,
    VenueRow,
)
from validation import ApiError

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

    All of these run one after another: SQLite takes its write lock up front,
    PostgreSQL an advisory lock. Nothing can therefore change between a check
    (membership, revision, open request) and the write that depends on it.
    """
    with session() as s:
        if s.connection().dialect.name == "sqlite":
            s.connection().exec_driver_sql("BEGIN IMMEDIATE")
        else:
            s.execute(text("SELECT pg_advisory_xact_lock(50505)"))
        yield s
        s.commit()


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


def str_to_uuid(s: str | None) -> uuid.UUID | None:
    if not s:
        return None
    try:
        return uuid.UUID(s)
    except ValueError:
        return None


def utcnow() -> datetime:
    return datetime.now(UTC)


def as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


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
            eventim_ids=attrs.get("eventim_ids") or [],
            schedule=attrs.get("schedule") or [],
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
        # Nur wenn vorhanden: alte Zeilen sollen sich durch bloßes Speichern nicht ändern.
        if event.eventim_ids:
            attrs["eventim_ids"] = event.eventim_ids
        if event.schedule:
            attrs["schedule"] = event.schedule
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
                {
                    k: v
                    for k, v in c.to_dict().items()
                    if k != "tags"
                    and not (k == "eventim_id" and v is None)
                    and not (k == "no_support" and not v)
                }
                for c in event.concerts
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


_EVENT_COLUMNS = (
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
)


def store_event(row: EventRow, ev: Event) -> bool:
    """Copy `ev` to its row. A real change increases `updated_at`, which serves
    as the revision. Returns whether anything changed."""
    new = event_to_row(ev)
    changed = [c for c in _EVENT_COLUMNS if getattr(row, c) != getattr(new, c)]
    for col in changed:
        setattr(row, col, getattr(new, col))
    if changed:
        bump_revision(row)
    return bool(changed)


def bump_revision(row: EventRow) -> None:
    row.updated_at = max(datetime.now(UTC), as_utc(row.updated_at) + timedelta(microseconds=1))


# ── CRUD: images ─────────────────────────────────────────────────────────────


def event_images(ev: Event) -> set[str]:
    return {i for i in (ev.poster, getattr(ev, "logo", None)) if i}


def _readable(uid: uuid.UUID, user_id: str):
    """Condition for `Image`: `user_id` uploaded it, or it is a profile picture,
    used in the artist catalogue, in an event the account is a member of or in an
    event that a friend shows in the friends' feed."""
    in_event = (
        select(EventRow.id)
        .join(EventMember, EventMember.event_id == EventRow.id)
        .where(
            or_(EventRow.poster_id == uid, EventRow.logo_id == uid),
            or_(
                EventMember.user_id == user_id,
                and_(
                    EventMember.user_id.in_(friends_of(user_id)),
                    EventMember.friends_hidden.is_(False),
                ),
            ),
        )
        .exists()
    )
    is_avatar = select(User.id).where(User.avatar_id == uid).exists()
    return and_(
        Image.id == uid,
        or_(Image.owner_id == user_id, is_avatar, in_catalogue(uid), in_event),
    )


def in_catalogue(image_id):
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


def require_images(s: Session, user_id: str, image_ids: Iterable[str]) -> None:
    """Refuse references to images the account cannot read itself. Profile
    pictures cannot be reused, because they are deleted when replaced."""
    for image_id in image_ids:
        kind = s.exec(select(Image.kind).where(_readable(uuid.UUID(image_id), user_id))).first()
        if kind is None or kind == "avatar":
            raise ApiError(400, "Unbekanntes Bild")


def create_image(
    data: bytes, kind: str, mime: str, filename: str | None = None, owner_id: str | None = None
) -> str:
    img = Image(kind=kind, mime=mime, filename=filename, data=data, owner_id=owner_id)
    with session() as s:
        s.add(img)
        s.commit()
    return str(img.id)


def get_image_info(img_id: str, user_id: str) -> Any:
    """`id`, `mime` and `size` of an image the account may see, without reading the
    image itself; else None."""
    uid = str_to_uuid(img_id)
    if not uid:
        return None
    with session() as s:
        return s.exec(
            select(Image.id, Image.mime, func.length(Image.data).label("size")).where(
                _readable(uid, user_id)
            )
        ).first()


def get_image(img_id: str) -> bytes | None:
    """The content; whether the account may see it is up to `get_image_info()`."""
    with session() as s:
        return s.exec(select(Image.data).where(Image.id == str_to_uuid(img_id))).first()


# ── Unused images ─────────────────────────────────────────────────────────────
# Images are uploaded before the event or artist using them is saved, and stay
# behind when they are replaced. An image is deleted once nothing has used it for
# IMAGE_GRACE. Since when that is, `delete_unused_images()` notes itself: the age
# of the image says nothing about it, and an open editor may still refer to an
# image that somebody else just replaced.

# Every column that refers to an image. A missing one would lose images, so a
# test compares this list with the tables.
IMAGE_COLUMNS = (
    EventRow.poster_id,
    EventRow.logo_id,
    ArtistRow.logo_id,
    ArtistRow.photo_id,
    ArtistRow.logo_mono_id,
    User.avatar_id,
)
IMAGE_GRACE = timedelta(days=7)
_TIDY_INTERVAL = 24 * 60 * 60  # seconds
_UNUSED_SINCE = "unused_images"  # row in `app_secrets`: image id → time, as JSON

_tidy_lock = threading.Lock()
_tidied_at: float | None = None


def _unused():
    return and_(*(Image.id.not_in(select(c).where(c.is_not(None))) for c in IMAGE_COLUMNS))


def delete_unused_images() -> int:
    """Note which images are unused, delete those that have been for long enough."""
    now = utcnow()
    with write_session() as s:
        row = s.get(AppSecretRow, _UNUSED_SINCE)
        since = json.loads(row.value) if row else {}
        unused = {str(i) for i in s.exec(select(Image.id).where(_unused()))}
        due = [
            uuid.UUID(i)
            for i in unused
            if i in since and datetime.fromisoformat(since[i]) <= now - IMAGE_GRACE
        ][:500]
        deleted = 0
        if due:
            deleted = s.execute(
                delete(Image).where(
                    Image.id.in_(due), Image.created_at <= now - IMAGE_GRACE, _unused()
                )
            ).rowcount
            unused = {str(i) for i in s.exec(select(Image.id).where(_unused()))}
        noted = {i: since.get(i, now.isoformat()) for i in sorted(unused)}
        if noted != since:
            s.merge(AppSecretRow(name=_UNUSED_SINCE, value=json.dumps(noted)))
    return deleted


def tidy_images() -> None:
    """`delete_unused_images()` at most once a day; called at the start, after the
    upgrade, and with uploads. A failure must not get in the way of either."""
    global _tidied_at
    with _tidy_lock:
        if _tidied_at is not None and time.monotonic() - _tidied_at < _TIDY_INTERVAL:
            return
        _tidied_at = time.monotonic()
    try:
        deleted = delete_unused_images()
    except (SQLAlchemyError, ValueError) as e:
        print(f"[db] Unbenutzte Bilder konnten nicht geprüft werden: {type(e).__name__}")
        return
    if deleted:
        print(f"[db] Unbenutzte Bilder gelöscht: {deleted}")


# ── CRUD: key-value stores ────────────────────────────────────────────────────


def get_user_kv(user_id: str, key: str) -> Any:
    """Return the account's value for `key`, or None when unset."""
    with session() as s:
        row = s.get(UserKv, (user_id, key))
        return row.value if row else None


def set_user_kv(user_id: str, key: str, value: Any) -> None:
    with write_session() as s:
        s.merge(UserKv(user_id=user_id, key=key, value=value, updated_at=datetime.now(UTC)))


def edit_ratings(s: Session, change: Callable[[dict], None], user_id: str | None = None) -> None:
    """Apply `change` to the ratings (`{event_id: {act: value}}`) of one account,
    or of all accounts."""
    query = select(UserKv).where(UserKv.key == "ratings")
    if user_id is not None:
        query = query.where(UserKv.user_id == user_id)
    for row in s.exec(query).all():
        if not isinstance(row.value, dict):
            continue
        ratings = {k: dict(v) if isinstance(v, dict) else v for k, v in row.value.items()}
        change(ratings)
        if ratings != row.value:
            row.value = ratings
            row.updated_at = datetime.now(UTC)


def rename_acts(ratings: dict, rename: Callable[[str, str], str]) -> None:
    """Rename acts via `rename(event_id, act)`. If both names are rated, the
    value already stored under the new name wins."""
    for eid, acts in ratings.items():
        if not isinstance(acts, dict):
            continue
        moved = {act: new for act in acts if (new := rename(eid, act)) != act}
        values = [(new, acts.pop(act)) for act, new in moved.items()]
        for new, value in values:
            if acts.get(new) is None:
                acts[new] = value


# ── CRUD: accounts ────────────────────────────────────────────────────────────

SESSION_LIFETIME = timedelta(days=365)
INVITE_LIFETIME = timedelta(days=7)


def _first_admin(s: Session) -> User | None:
    return s.exec(select(User).where(User.is_admin).order_by(User.created_at, User.id)).first()


def first_admin(s: Session) -> User:
    """The first admin account, created if there is none yet."""
    admin = _first_admin(s)
    if admin is None:
        admin = User(username="admin", is_admin=True)
        s.add(admin)
        s.flush()
    return admin


def ensure_first_admin() -> User:
    with session() as s:
        admin = _first_admin(s)
    if admin:  # the normal case, without taking the write lock
        return admin
    with write_session() as s:
        return first_admin(s)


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
        admin = first_admin(s)
        _set_password(s, admin, password_hash)
        admin.disabled = False
        s.merge(AppSecretRow(name=fingerprint_name, value=fingerprint))


def get_user(user_id: str) -> User | None:
    with session() as s:
        return s.get(User, user_id)


def find_user(username: str) -> User | None:
    with session() as s:
        return s.exec(select(User).where(User.username == username)).first()


def display_names(users: Iterable[User]) -> dict[str, str]:
    """The names shown to others, by account id: the first name if it is unique,
    else with the shortest unambiguous beginning of the last name ("Tim C.")."""
    users = list(users)
    same_first = defaultdict(list)
    for user in users:
        same_first[user.first_name.casefold()].append(user)
    names = {}
    for user in users:
        first, last = user.first_name, user.last_name
        others = [u.last_name.casefold() for u in same_first[first.casefold()] if u is not user]
        if not first:
            names[user.id] = "Admin" if user.is_admin else "Unbekannt"
        elif not others or not last:
            names[user.id] = first
        else:
            for length in range(1, len(last)):
                start = last[:length]
                if not any(o.startswith(start.casefold()) for o in others):
                    names[user.id] = f"{first} {start.rstrip()}."
                    break
            else:
                names[user.id] = f"{first} {last}"
    return names


def load_people(s: Session) -> dict[str, dict]:
    """All accounts as shown to others (`{id, name, avatar}`), by id."""
    users = s.exec(select(User)).all()
    names = display_names(users)
    return {
        u.id: {
            "id": u.id,
            "name": names[u.id],
            "avatar": str(u.avatar_id) if u.avatar_id else None,
        }
        for u in users
    }


def get_people() -> dict[str, dict]:
    with session() as s:
        return load_people(s)


def list_directory(user_id: str) -> list[dict]:
    """All other active accounts as people, with whether they are friends."""
    with session() as s:
        people = load_people(s)
        friends = set(s.exec(friends_of(user_id)))
        active = s.exec(select(User.id).where(User.id != user_id, User.disabled.is_(False)))
        return sorted(
            ({**people[uid], "friend": uid in friends} for uid in active),
            key=lambda p: p["name"].casefold(),
        )


def friends_of(user_id: str):
    """Query for the ids of the active accounts that are friends of `user_id`."""
    return (
        select(User.id)
        .join(
            Friendship,
            or_(
                and_(Friendship.user_a == user_id, Friendship.user_b == User.id),
                and_(Friendship.user_b == user_id, Friendship.user_a == User.id),
            ),
        )
        .where(Friendship.status == "accepted", User.disabled.is_(False))
    )


def list_users() -> list[tuple[User, dict, datetime | None, int]]:
    """All accounts: row, person, time last seen and number of events."""
    with session() as s:
        seen = dict(
            s.exec(
                select(UserSession.user_id, func.max(UserSession.last_seen)).group_by(
                    UserSession.user_id
                )
            ).all()
        )
        events = dict(
            s.exec(select(EventMember.user_id, func.count()).group_by(EventMember.user_id)).all()
        )
        people = load_people(s)
        users = s.exec(select(User).order_by(User.created_at, User.id)).all()
        return [(u, people[u.id], seen.get(u.id), events.get(u.id, 0)) for u in users]


def _require_free_username(s: Session, username: str, user_id: str | None = None) -> None:
    taken = s.exec(select(User.id).where(User.username == username)).first()
    if taken and taken != user_id:
        raise ApiError(400, "Der Benutzername ist bereits vergeben.")


def update_account(user_id: str, username: str | None = None, **names: str) -> User:
    """Change the username and/or `first_name` and `last_name`."""
    with write_session() as s:
        user = s.get_one(User, user_id)
        for key, value in names.items():
            setattr(user, key, value)
        if username is not None:
            _require_free_username(s, username, user_id)
            user.username = username
        return user


def set_avatar(user_id: str, data: bytes | None = None, mime: str = "") -> User:
    """Replace the profile picture, or remove it without `data`."""
    with write_session() as s:
        user = s.get_one(User, user_id)
        old, user.avatar_id = user.avatar_id, None
        if data is not None:
            image = Image(kind="avatar", mime=mime, data=data, owner_id=user_id)
            s.add(image)
            user.avatar_id = image.id
        if old:
            s.execute(delete(Image).where(Image.id == old))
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


def require_manageable(s: Session, user_id: str, acting_id: str) -> User:
    user = s.get(User, user_id)
    if not user:
        raise ApiError(404, "Konto nicht gefunden")
    first = _first_admin(s)
    if user.id == acting_id or (first and user.id == first.id):
        raise ApiError(400, "Dieses Konto kann nicht gesperrt oder gelöscht werden.")
    return user


def set_user_disabled(user_id: str, disabled: bool, acting_id: str) -> User:
    with write_session() as s:
        user = require_manageable(s, user_id, acting_id)
        user.disabled = disabled
        s.execute(delete(UserSession).where(UserSession.user_id == user_id))
        s.execute(delete(UserInvite).where(UserInvite.user_id == user_id))
        return user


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
        if as_utc(login.last_seen) < now - timedelta(hours=1):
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


def create_user_invite(
    token_hash: str, user_id: str | None = None, created_by: str | None = None
) -> UserInvite:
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
            token_hash=token_hash,
            user_id=user_id,
            created_by=created_by,
            expires_at=datetime.now(UTC) + INVITE_LIFETIME,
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
    token_hash: str, password_hash: str, username: str = "", **names: str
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
            user = User(username=username, password_hash=password_hash, **names)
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


# ── Storage usage ─────────────────────────────────────────────────────────────


def storage_info() -> dict:
    """Sizes and counts for admins, no contents."""
    with session() as s:
        total: int = 0
        free, copies = None, []
        path = engine.url.database
        if engine.dialect.name != "sqlite":
            total = s.execute(text("SELECT pg_database_size(current_database())")).scalar_one()
        elif path and path != ":memory:":
            file = Path(path)
            wal = file.with_name(file.name + "-wal")
            total = sum(f.stat().st_size for f in (file, wal) if f.exists())
            free = shutil.disk_usage(file.parent).free
            copies = [
                {"name": f.name, "bytes": f.stat().st_size}
                for f in sorted(file.parent.glob(f"{glob.escape(file.stem)}-vor-*.db"))
            ]
        size = func.coalesce(func.sum(func.length(Image.data)), 0)
        images = {
            owner: (count, int(size_))
            for owner, count, size_ in s.exec(
                select(Image.owner_id, func.count(), size).group_by(Image.owner_id)
            )
        }
        ticket_files = s.exec(
            select(func.count(), func.coalesce(func.sum(TicketFile.size), 0))
        ).one()
        unused = s.exec(select(func.count(), size).where(_unused())).one()
        events = dict(
            s.exec(select(EventMember.user_id, func.count()).group_by(EventMember.user_id)).all()
        )
        return {
            "total_bytes": total,
            "images": {
                "count": sum(c for c, _ in images.values()),
                "bytes": sum(b for _, b in images.values()),
            },
            "ticket_files": {"count": ticket_files[0], "bytes": int(ticket_files[1])},
            "unused_images": {"count": unused[0], "bytes": int(unused[1])},
            "free_bytes": free,
            "copies": copies,
            "accounts": [
                {
                    **person,
                    "events": events.get(uid, 0),
                    "images": images.get(uid, (0, 0))[0],
                    "image_bytes": images.get(uid, (0, 0))[1],
                }
                for uid, person in load_people(s).items()
            ],
        }
