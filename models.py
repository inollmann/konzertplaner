"""SQLModel table definitions for Konzertplaner (PostgreSQL)."""

import uuid
from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import JSON, Column, DateTime, Index, LargeBinary, inspect, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlmodel import Field, SQLModel


class Image(SQLModel, table=True):
    __tablename__ = "images"

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    kind: str = ""  # 'poster' | 'logo' | 'festival-logo' | 'photo' | 'avatar'
    mime: str = ""
    filename: str | None = None
    owner_id: str | None = None  # uploading account
    data: bytes = Field(sa_column=Column(LargeBinary, nullable=False))
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class EventRow(SQLModel, table=True):
    __tablename__ = "events"

    id: str = Field(primary_key=True)
    owner_id: str | None = None  # legacy (0.4.0), replaced by `event_members`
    event_type: str = "tour"  # 'tour' | 'festival'
    name: str = ""
    city: str | None = None
    venue: str | None = None
    start_date: date | None = None
    end_date: date | None = None
    poster_id: uuid.UUID | None = None
    logo_id: uuid.UUID | None = None
    comment: str = ""
    attrs: dict = Field(sa_column=Column(JSON().with_variant(JSONB, "postgresql")))
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class ArtistRow(SQLModel, table=True):
    __tablename__ = "artists"

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    name: str = ""
    logo_id: uuid.UUID | None = None
    photo_id: uuid.UUID | None = None
    logo_mono_id: uuid.UUID | None = None
    followed: bool = False  # legacy, replaced by `artist_follows`
    eventim_name: str | None = None
    eventim_id: str | None = None
    setlistfm_mbid: str | None = None  # MusicBrainz id of the band on setlist.fm
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class VenueRow(SQLModel, table=True):
    __tablename__ = "venues"

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    name: str = ""
    city: str = ""
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    # Coordinates, see `geocoding.py`.
    lat: float | None = None
    lon: float | None = None
    geo_source: str | None = None  # 'search' | 'manual' | 'removed' (by hand)
    geo_searched_at: datetime | None = Field(
        default=None, sa_type=DateTime(timezone=True), nullable=True
    )


class KvRow(SQLModel, table=True):
    """Legacy (< 0.4.0): only read by the upgrade, which moves it to `user_kv`."""

    __tablename__ = "kv"

    key: str = Field(primary_key=True)
    value: Any = Field(sa_column=Column(JSON().with_variant(JSONB, "postgresql")))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class AppSecretRow(SQLModel, table=True):
    """Server-side secrets (e.g. the session signing secret). Deliberately not
    reachable through any API route."""

    __tablename__ = "app_secrets"

    name: str = Field(primary_key=True)
    value: str = ""


# ── Accounts & sharing ────────────────────────────────────────────────────────


def _utcnow() -> datetime:
    return datetime.now(UTC)


def _tz_datetime(**kwargs) -> Any:
    """Timezone-aware column. SQLite drops the offset; all values are UTC."""
    return Field(sa_type=DateTime(timezone=True), **kwargs)  # type: ignore[call-overload]


class User(SQLModel, table=True):
    __tablename__ = "users"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    username: str = Field(unique=True)  # lower case
    name: str = ""  # legacy (0.4.0), replaced by `first_name` and `last_name`
    first_name: str = ""
    last_name: str = ""
    avatar_id: uuid.UUID | None = None
    password_hash: str | None = None  # None = cannot log in
    is_admin: bool = False
    disabled: bool = False
    created_at: datetime = _tz_datetime(default_factory=_utcnow)


class UserSession(SQLModel, table=True):
    """A logged-in device. Only the hash of the cookie's token is stored."""

    __tablename__ = "user_sessions"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    token_hash: str = Field(unique=True)
    user_id: str = Field(index=True)
    user_agent: str = ""
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    last_seen: datetime = _tz_datetime(default_factory=_utcnow)


class HomeAssistantAccess(SQLModel, table=True):
    """Lets Home Assistant read the next concert of an account (`ha_sensors.py`).
    Only the hash of the token is stored."""

    __tablename__ = "ha_access"

    user_id: str = Field(primary_key=True)
    token_hash: str = Field(unique=True)
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    last_used_at: datetime | None = _tz_datetime(default=None, nullable=True)


class PushSubscription(SQLModel, table=True):
    """Where to send push messages for a logged-in device (`push.py`). Only valid
    together with its row in `user_sessions`."""

    __tablename__ = "push_subscriptions"

    session_id: str = Field(primary_key=True)
    user_id: str = Field(index=True)
    endpoint: str = Field(unique=True)  # secret: whoever knows it can send
    p256dh: str = ""  # keys of the device, base64url
    auth: str = ""
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    last_success_at: datetime | None = _tz_datetime(default=None, nullable=True)


class CalendarFeed(SQLModel, table=True):
    """Secret link under which calendar apps read the dates (`calendar_feed.py`).
    Stored readable, so that it can be added on further devices."""

    __tablename__ = "calendar_feeds"

    user_id: str = Field(primary_key=True)
    token: str = Field(unique=True)
    tickets: bool = True  # which dates it contains, by the account's own tag
    watchlist: bool = True
    untagged: bool = False
    created_at: datetime = _tz_datetime(default_factory=_utcnow)


class UserInvite(SQLModel, table=True):
    """Single-use link for a new account, or a password reset if `user_id` is set."""

    __tablename__ = "user_invites"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    token_hash: str = Field(unique=True)
    user_id: str | None = None
    created_by: str | None = None
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    expires_at: datetime = _tz_datetime()


class EventMember(SQLModel, table=True):
    """Who has an event in their list. All members have the same rights."""

    __tablename__ = "event_members"

    event_id: str = Field(primary_key=True)
    user_id: str = Field(primary_key=True, index=True)
    added_by: str | None = None
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    note: str = ""  # personal, never shown to anybody else
    friends_hidden: bool = False  # personal: not shown to the own friends
    # personal: ids of the acts in the festival's schedule that the account wants to see
    schedule_picks: list = Field(
        default_factory=list, sa_column=Column(JSON().with_variant(JSONB, "postgresql"))
    )
    schedule_shared: bool = False  # personal: the own friends may see `schedule_picks`


class TicketRequest(SQLModel, table=True):
    """Somebody says they have a ticket for `to_user`, who accepts or declines."""

    __tablename__ = "ticket_requests"
    __table_args__ = (
        Index(
            "ux_ticket_requests_pending",
            "event_id",
            "concert_id",
            "to_user",
            unique=True,
            sqlite_where=text("status = 'pending'"),
            postgresql_where=text("status = 'pending'"),
        ),
    )

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    event_id: str = Field(index=True)
    concert_id: str = ""  # "" = festival
    from_user: str = ""
    to_user: str = ""
    message: str = ""
    status: str = "pending"  # 'pending' | 'accepted' | 'declined'
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    decided_at: datetime | None = _tz_datetime(default=None, nullable=True)


class Notification(SQLModel, table=True):
    __tablename__ = "notifications"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    user_id: str = Field(index=True)
    # 'share' | 'ticket_request' | 'ticket_accepted' | 'ticket_declined'
    # | 'friend_request' | 'friend_accepted' | 'songs_ready' | 'song_reminder'
    # | 'new_dates' | 'event_change' | 'concert_tomorrow' | 'rate_concert'
    type: str = ""
    actor_id: str | None = None  # None for news that come from the app itself
    event_id: str | None = None
    request_id: str | None = None
    month: str | None = None  # 'YYYY-MM', only for the news about songs
    # 'new_dates': `tour_watch.py`, 'event_change': `concert_watch.py`, else `reminders.py`
    payload: Any = Field(
        default=None,
        sa_column=Column(
            JSON(none_as_null=True).with_variant(JSONB(none_as_null=True), "postgresql"),
            nullable=True,
        ),
    )
    read: bool = False
    push_pending: bool = False  # not yet looked at by `push.py`
    created_at: datetime = _tz_datetime(default_factory=_utcnow)


class Friendship(SQLModel, table=True):
    """Two accounts that see each other's events. The pair is stored sorted
    (`user_a < user_b`), so there is one row per pair."""

    __tablename__ = "friendships"

    user_a: str = Field(primary_key=True)
    user_b: str = Field(primary_key=True, index=True)
    requested_by: str = ""
    status: str = "pending"  # 'pending' | 'accepted'
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    accepted_at: datetime | None = _tz_datetime(default=None, nullable=True)


class CatalogueAlias(SQLModel, table=True):
    """Normalised name of a merged catalogue entry, pointing to the kept one."""

    __tablename__ = "catalogue_aliases"

    kind: str = Field(primary_key=True)  # 'artist' | 'venue'
    name_key: str = Field(primary_key=True)
    city_key: str = Field(default="", primary_key=True)
    target_id: uuid.UUID


class EventShare(SQLModel, table=True):
    """Legacy (0.4.0), replaced by `event_members`."""

    __tablename__ = "event_shares"

    event_id: str = Field(primary_key=True)
    user_id: str = Field(primary_key=True, index=True)
    can_edit: bool = False


class EventTag(SQLModel, table=True):
    """Personal tags of one account. `concert_id` is "" for festivals."""

    __tablename__ = "event_tags"

    event_id: str = Field(primary_key=True)
    user_id: str = Field(primary_key=True, index=True)
    concert_id: str = Field(primary_key=True)
    tags: list = Field(sa_column=Column(JSON().with_variant(JSONB, "postgresql")))


class Ticket(SQLModel, table=True):
    """What an account noted about its own ticket (`tickets.py`). Only for itself."""

    __tablename__ = "tickets"

    event_id: str = Field(primary_key=True)
    user_id: str = Field(primary_key=True, index=True)
    concert_id: str = Field(primary_key=True)  # "" = festival
    status: str = ""  # 'waiting' | 'here' (on paper) | 'digital'
    place: str = ""  # where the paper ticket is


class TicketFile(SQLModel, table=True):
    """Photo of a ticket, or a PDF or code for the entrance. Not in `images`, because
    nobody but the account itself may ever read it."""

    __tablename__ = "ticket_files"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    event_id: str = Field(index=True)
    user_id: str = Field(index=True)
    concert_id: str = ""  # "" = festival
    kind: str = ""  # 'photo' | 'entry'
    mime: str = ""
    name: str = ""
    size: int = 0
    data: bytes = Field(sa_column=Column(LargeBinary, nullable=False))
    created_at: datetime = _tz_datetime(default_factory=_utcnow)


class ArtistFollow(SQLModel, table=True):
    __tablename__ = "artist_follows"

    artist_id: uuid.UUID = Field(primary_key=True)
    user_id: str = Field(primary_key=True, index=True)


class TourWatch(SQLModel, table=True):
    """What `tour_watch.py` knows about the dates of a followed artist."""

    __tablename__ = "tour_watch"

    artist_id: uuid.UUID = Field(primary_key=True)
    search_name: str = ""  # searched on Eventim; another one starts over
    # Eventim id → {"date", "place"}, kept when a date disappears.
    known: dict = Field(sa_column=Column(JSON().with_variant(JSONB, "postgresql")))
    exact: bool = False  # Eventim knows an artist of exactly this name
    checked_at: datetime | None = _tz_datetime(default=None, nullable=True)  # None: no baseline
    next_check_at: datetime = _tz_datetime(default_factory=_utcnow)
    failures: int = 0  # in a row
    claim: str | None = None  # the check that is running


class EventimWatch(SQLModel, table=True):
    """What `concert_watch.py` last saw on Eventim of a date in somebody's list."""

    __tablename__ = "eventim_watch"

    product_id: str = Field(primary_key=True)
    seen_at: datetime | None = _tz_datetime(default=None, nullable=True)  # None: never found
    date: str = ""
    time: str = ""
    venue: str = ""
    city: str = ""
    link: str | None = None
    cancelled: bool = False
    # Earlier {"date", "venue", "city"}, the latest one last.
    former: list = Field(
        default_factory=list, sa_column=Column(JSON().with_variant(JSONB, "postgresql"))
    )
    next_check_at: datetime = _tz_datetime(default_factory=_utcnow)
    failures: int = 0  # in a row
    claim: str | None = None  # the check that is running


class UserKv(SQLModel, table=True):
    """Per-account client state (ratings, notifications, location settings)."""

    __tablename__ = "user_kv"

    user_id: str = Field(primary_key=True)
    key: str = Field(primary_key=True)
    value: Any = Field(sa_column=Column(JSON().with_variant(JSONB, "postgresql")))
    updated_at: datetime = _tz_datetime(default_factory=_utcnow)


class SongPick(SQLModel, table=True):
    """The song an account recommends to its friends in one month (`songs.py`). A
    deleted one of the current or an earlier month stays as an empty row."""

    __tablename__ = "song_picks"

    user_id: str = Field(primary_key=True)
    month: str = Field(primary_key=True)  # 'YYYY-MM'
    artist: str = ""  # '' = deleted
    title: str = ""
    comment: str = ""
    video_id: str | None = None  # None: only the link to the YouTube search
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    updated_at: datetime = _tz_datetime(default_factory=_utcnow)


class SongHeard(SQLModel, table=True):
    """`user_id` has listened to the song `owner_id` picked. Only for `user_id`."""

    __tablename__ = "song_heard"

    user_id: str = Field(primary_key=True)
    owner_id: str = Field(primary_key=True)
    month: str = Field(primary_key=True)  # 'YYYY-MM'
    heard_at: datetime = _tz_datetime(default_factory=_utcnow)


class SetlistCache(SQLModel, table=True):
    """Short-lived answers of web services (`services.py`)."""

    __tablename__ = "setlist_cache"

    key: str = Field(primary_key=True)
    value: Any = Field(sa_column=Column(JSON().with_variant(JSONB, "postgresql")))
    fetched_at: datetime = _tz_datetime(default_factory=_utcnow)


class CityLocation(SQLModel, table=True):
    """Coordinates of a city (`geocoding.py`). `lat` is None if it was not found."""

    __tablename__ = "city_locations"

    key: str = Field(primary_key=True)  # `catalogue.name_key` of the city
    lat: float | None = None
    lon: float | None = None
    searched_at: datetime = _tz_datetime(default_factory=_utcnow)


# ── Column migration ──────────────────────────────────────────────────────────


def add_missing_columns(connection) -> None:
    """Add columns introduced after a table was first created (`create_all` only
    creates missing tables). Works on SQLite and PostgreSQL."""
    inspector = inspect(connection)
    postgresql = connection.dialect.name == "postgresql"
    uuid_type = "UUID" if postgresql else "CHAR(32)"
    json_type = "JSONB" if postgresql else "JSON"
    for table, column, sql_type in (
        ("artists", "logo_mono_id", uuid_type),
        ("artists", "setlistfm_mbid", "VARCHAR"),
        ("venues", "lat", "DOUBLE PRECISION"),
        ("venues", "lon", "DOUBLE PRECISION"),
        ("venues", "geo_source", "VARCHAR"),
        ("venues", "geo_searched_at", "TIMESTAMP WITH TIME ZONE" if postgresql else "DATETIME"),
        ("events", "owner_id", "VARCHAR"),
        ("images", "owner_id", "VARCHAR"),
        ("notifications", "month", "VARCHAR"),
        ("notifications", "payload", json_type),
        ("notifications", "push_pending", "BOOLEAN DEFAULT FALSE NOT NULL"),
        ("users", "first_name", "VARCHAR DEFAULT '' NOT NULL"),
        ("users", "last_name", "VARCHAR DEFAULT '' NOT NULL"),
        ("users", "avatar_id", uuid_type),
        ("user_invites", "created_by", "VARCHAR"),
        ("event_members", "friends_hidden", "BOOLEAN DEFAULT FALSE NOT NULL"),
        ("event_members", "schedule_picks", f"{json_type} DEFAULT '[]' NOT NULL"),
        ("event_members", "schedule_shared", "BOOLEAN DEFAULT FALSE NOT NULL"),
    ):
        if column not in {c["name"] for c in inspector.get_columns(table)}:
            connection.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {column} {sql_type}")
