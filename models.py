"""SQLModel table definitions for Konzertplaner (PostgreSQL)."""

import uuid
from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import JSON, Column, DateTime, LargeBinary, inspect
from sqlalchemy.dialects.postgresql import JSONB
from sqlmodel import Field, SQLModel


class Image(SQLModel, table=True):
    __tablename__ = "images"

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    kind: str = ""  # 'poster' | 'logo' | 'festival-logo' | 'photo'
    mime: str = ""
    filename: str | None = None
    owner_id: str | None = None  # uploading account
    data: bytes = Field(sa_column=Column(LargeBinary, nullable=False))
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class EventRow(SQLModel, table=True):
    __tablename__ = "events"

    id: str = Field(primary_key=True)
    owner_id: str | None = None  # None only until `init_db` assigns the first admin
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
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class VenueRow(SQLModel, table=True):
    __tablename__ = "venues"

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    name: str = ""
    city: str = ""
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class KvRow(SQLModel, table=True):
    """Server-side caches (e.g. `repo-update`). Not reachable through the API;
    per-account client state lives in `user_kv`."""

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
    name: str = ""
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


class UserInvite(SQLModel, table=True):
    """Single-use link for a new account, or a password reset if `user_id` is set."""

    __tablename__ = "user_invites"

    id: str = Field(default_factory=lambda: str(uuid.uuid4()), primary_key=True)
    token_hash: str = Field(unique=True)
    user_id: str | None = None
    created_at: datetime = _tz_datetime(default_factory=_utcnow)
    expires_at: datetime = _tz_datetime()


class EventShare(SQLModel, table=True):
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


class ArtistFollow(SQLModel, table=True):
    __tablename__ = "artist_follows"

    artist_id: uuid.UUID = Field(primary_key=True)
    user_id: str = Field(primary_key=True, index=True)


class UserKv(SQLModel, table=True):
    """Per-account client state (ratings, notifications, location settings)."""

    __tablename__ = "user_kv"

    user_id: str = Field(primary_key=True)
    key: str = Field(primary_key=True)
    value: Any = Field(sa_column=Column(JSON().with_variant(JSONB, "postgresql")))
    updated_at: datetime = _tz_datetime(default_factory=_utcnow)


# ── Column migration ──────────────────────────────────────────────────────────


def add_missing_columns(connection) -> None:
    """Add columns introduced after a table was first created (`create_all` only
    creates missing tables). Works on SQLite and PostgreSQL."""
    inspector = inspect(connection)
    for table, column, sql_type in (
        ("artists", "logo_mono_id", "UUID"),
        ("events", "owner_id", "VARCHAR"),
        ("images", "owner_id", "VARCHAR"),
    ):
        if column not in {c["name"] for c in inspector.get_columns(table)}:
            connection.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {column} {sql_type}")
