"""One-off migration: copy all Konzertplaner data from PostgreSQL to SQLite.

The app now defaults to a local SQLite database (``data/konzertplaner.db``) but
still supports PostgreSQL via the ``DATABASE_URL`` environment variable. This
script copies the existing rows of every mapped table from a source database
(typically PostgreSQL) into a target SQLite file.

All primary keys are UUIDs and there are no foreign-key constraints between
tables, so the copy order does not matter. Rows are written with
``Session.merge`` to make the migration idempotent (safe to re-run).

Sources from any older version work too: the app converts their data on its next
start (e.g. events without an account go to the first admin). If the source has
accounts, they replace those of the target. Login sessions, secrets and cached
answers of web services are not copied, so every device has to log in again.

Usage examples::

    # From PostgreSQL into a SQLite file (plain path is converted automatically)
    uv run python scripts/migrate_pg_to_sqlite.py \\
        --source postgresql+psycopg://kp:kp@localhost:5432/kp \\
        --target data/konzertplaner.db

    # Using an explicit SQLite URL
    uv run python scripts/migrate_pg_to_sqlite.py \\
        --source postgresql+psycopg://kp:kp@localhost:5432/kp \\
        --target sqlite:///data/konzertplaner.db

    # Overwrite a target that already contains rows
    uv run python scripts/migrate_pg_to_sqlite.py \\
        --source postgresql+psycopg://kp:kp@localhost:5432/kp \\
        --target data/konzertplaner.db --force
"""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from sqlalchemy import create_engine, delete, func, inspect, or_, update  # noqa: E402
from sqlalchemy import select as sa_select  # noqa: E402
from sqlalchemy.exc import SQLAlchemyError  # noqa: E402
from sqlmodel import Session, SQLModel, select  # noqa: E402

from models import (  # noqa: E402
    AppSecretRow,
    ArtistRow,
    CatalogueAlias,
    EventMember,
    EventRow,
    Friendship,
    Image,
    KvRow,
    PushSubscription,
    SetlistCache,
    SongHeard,
    TicketRequest,
    User,
    UserSession,
    VenueRow,
    add_missing_columns,
)

# Shared content, copied first. A target with rows in one of these is not empty.
CONTENT_MODELS = [Image, EventRow, ArtistRow, VenueRow, KvRow, CatalogueAlias]
# Left out on purpose: logins, their push subscriptions, secrets and short-lived
# answers of web services.
SKIPPED_MODELS = {UserSession, PushSubscription, AppSecretRow, SetlistCache}


def _all_models() -> list:
    """Every mapped table, so that a new one cannot be forgotten: content, then the
    accounts, then what belongs to them."""
    known = {m.class_ for m in SQLModel._sa_registry.mappers}
    rest = known - SKIPPED_MODELS - {*CONTENT_MODELS, User}
    return [*CONTENT_MODELS, User, *sorted(rest, key=lambda m: m.__tablename__)]


def _target_url_and_path(target: str) -> tuple[str, Path | None]:
    """Return the SQLite URL and (when derivable) the filesystem path."""
    if target.startswith("sqlite"):
        raw = target.split(":///", 1)[-1]
        return target, (Path(raw) if raw else None)
    path = Path(target).resolve()
    return f"sqlite:///{path.as_posix()}", path


def _read_rows(source_engine, model) -> list:
    """All rows of a table. Tables and columns the source does not have yet are
    skipped, leaving the model's defaults."""
    inspector = inspect(source_engine)
    if not inspector.has_table(model.__tablename__):
        return []
    existing = {c["name"] for c in inspector.get_columns(model.__tablename__)}
    columns = [c for c in model.__table__.columns if c.name in existing]
    with source_engine.connect() as conn:
        return [model(**row) for row in conn.execute(sa_select(*columns)).mappings()]


def _replace_accounts(target_session: Session, users: list[User]) -> None:
    """Drop target accounts that the source does not know (e.g. the admin created
    when the app was first started), handing their content to the source's admin."""
    admins = sorted((u for u in users if u.is_admin), key=lambda u: u.created_at)
    admin_id = admins[0].id if admins else None
    known = [u.id for u in users]
    for model in (EventRow, Image):
        target_session.execute(
            update(model).where(model.owner_id.not_in(known)).values(owner_id=admin_id)
        )
    unknown_members = target_session.exec(
        select(EventMember).where(EventMember.user_id.not_in(known))
    ).all()
    for member in unknown_members:
        target_session.delete(member)
        if admin_id and not target_session.get(EventMember, (member.event_id, admin_id)):
            target_session.add(
                EventMember(
                    event_id=member.event_id,
                    user_id=admin_id,
                    note=member.note,
                    friends_hidden=member.friends_hidden,
                )
            )
    for model in [*_all_models(), UserSession]:
        if model is not EventMember and "user_id" in model.__table__.columns:
            target_session.execute(delete(model).where(model.user_id.not_in(known)))
    target_session.execute(delete(SongHeard).where(SongHeard.owner_id.not_in(known)))
    target_session.execute(
        delete(TicketRequest).where(
            or_(TicketRequest.from_user.not_in(known), TicketRequest.to_user.not_in(known))
        )
    )
    target_session.execute(
        delete(Friendship).where(
            or_(Friendship.user_a.not_in(known), Friendship.user_b.not_in(known))
        )
    )
    target_session.execute(delete(User).where(User.id.not_in(known)))


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Copy all Konzertplaner data from PostgreSQL to SQLite.",
    )
    parser.add_argument(
        "--source",
        required=True,
        help="Source database URL, e.g. postgresql+psycopg://kp:kp@localhost:5432/kp",
    )
    parser.add_argument(
        "--target",
        required=True,
        help="Target SQLite URL (sqlite:///...) or a plain filesystem path.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Allow overwriting a target that already contains rows.",
    )
    return parser.parse_args()


def main() -> int:
    args = _parse_args()

    target_url, db_path = _target_url_and_path(args.target)
    if db_path is not None:
        db_path.parent.mkdir(parents=True, exist_ok=True)

    source_engine = create_engine(args.source)
    target_engine = create_engine(target_url, connect_args={"check_same_thread": False})

    # Pre-flight: refuse to touch a target that already has data unless --force.
    # Not even its schema: the app recognises by it that a backup is due.
    existing = set(inspect(target_engine).get_table_names())
    with Session(target_engine) as target_session:
        for model in CONTENT_MODELS:
            if model.__tablename__ not in existing:
                continue
            count = target_session.exec(select(func.count()).select_from(model)).one()
            if count and not args.force:
                print(
                    f"error: target table '{model.__tablename__}' already contains "
                    f"{count} rows; re-run with --force to overwrite",
                    file=sys.stderr,
                )
                return 1

    try:
        data = [(model, _read_rows(source_engine, model)) for model in _all_models()]
    except SQLAlchemyError as exc:
        print(f"error: cannot read from source database: {exc}", file=sys.stderr)
        return 1

    SQLModel.metadata.create_all(target_engine)
    with target_engine.begin() as conn:
        add_missing_columns(conn)
    if not inspect(source_engine).has_table(EventMember.__tablename__):
        # The app converts events without members, so do not keep members from an
        # earlier run for the events that are copied again.
        copied = [row.id for row in dict(data)[EventRow]]
        with Session(target_engine) as target_session:
            target_session.execute(delete(EventMember).where(EventMember.event_id.in_(copied)))
            target_session.commit()

    total = 0
    for model, rows in data:
        with Session(target_engine) as target_session:
            if model is User and rows:
                _replace_accounts(target_session, rows)
            for row in rows:
                target_session.merge(row)
            target_session.commit()

        print(f"{model.__tablename__}: copied {len(rows)} rows")
        total += len(rows)

    print(f"total: copied {total} rows")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
