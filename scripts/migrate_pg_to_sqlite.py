"""One-off migration: copy all Konzertplaner data from PostgreSQL to SQLite.

The app now defaults to a local SQLite database (``data/konzertplaner.db``) but
still supports PostgreSQL via the ``DATABASE_URL`` environment variable. This
script copies the existing rows of every mapped table from a source database
(typically PostgreSQL) into a target SQLite file.

All primary keys are UUIDs and there are no foreign-key constraints between
tables, so the copy order does not matter. Rows are written with
``Session.merge`` to make the migration idempotent (safe to re-run).

Sources from before 0.4.0 (without accounts) work too: the app hands their data
to the first admin on its next start. If the source has accounts, they replace
those of the target. Login sessions and secrets are not copied, so every device
has to log in again.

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

from sqlalchemy import create_engine, delete, func, inspect, update  # noqa: E402
from sqlalchemy import select as sa_select  # noqa: E402
from sqlalchemy.exc import SQLAlchemyError  # noqa: E402
from sqlmodel import Session, SQLModel, select  # noqa: E402

from models import (  # noqa: E402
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

# Fixed copy order: images first, then events, artists, venues and the kv store.
MODELS = [Image, EventRow, ArtistRow, VenueRow, KvRow]
# Accounts and what belongs to them.
ACCOUNT_MODELS = [User, UserInvite, EventShare, EventTag, ArtistFollow, UserKv]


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
    known = [u.id for u in users]
    for model in (EventRow, Image):
        target_session.execute(
            update(model)
            .where(model.owner_id.not_in(known))
            .values(owner_id=admins[0].id if admins else None)
        )
    for model in (EventShare, EventTag, ArtistFollow, UserKv, UserSession, UserInvite):
        target_session.execute(delete(model).where(model.user_id.not_in(known)))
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
    SQLModel.metadata.create_all(target_engine)
    with target_engine.begin() as conn:
        add_missing_columns(conn)

    # Pre-flight: refuse to touch a target that already has data unless --force.
    with Session(target_engine) as target_session:
        for model in MODELS:
            count = target_session.exec(select(func.count()).select_from(model)).one()
            if count and not args.force:
                print(
                    f"error: target table '{model.__tablename__}' already contains "
                    f"{count} rows; re-run with --force to overwrite",
                    file=sys.stderr,
                )
                return 1

    try:
        data = [(model, _read_rows(source_engine, model)) for model in MODELS + ACCOUNT_MODELS]
    except SQLAlchemyError as exc:
        print(f"error: cannot read from source database: {exc}", file=sys.stderr)
        return 1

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
