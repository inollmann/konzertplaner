"""The own ticket of a concert: is the paper ticket there, where is it, photos of
it for the collection and, optionally, a PDF or QR code for the entrance.

All of this is personal, like tags and notes, but nobody else learns anything
about it: not the other members, not friends, not admins. Whoever has the code can
use the ticket. The files are therefore in their own table and not in `images`,
which friends and members can partly read, and `read_file` only knows the account
that uploaded them.

`concert_id` is "" for festivals. If a member removes a concert, the files of the
others stay (`lost_tickets` in the event JSON) until their owner deletes them.
"""

from collections.abc import Iterable

from sqlalchemy import delete, func, update
from sqlmodel import Session, select

import db
from models import Ticket, TicketFile
from validation import ApiError, clean_text, upload_mime

STATUSES = ("", "waiting", "here", "digital")
KINDS = ("photo", "entry")  # for the collection | for the entrance
MAX_FILES = 10  # per concert
MAX_BYTES = 20 * 1024 * 1024
PDF = "application/pdf"


# ── Input ─────────────────────────────────────────────────────────────────────


def clean_ticket(data: dict) -> tuple[str, str]:
    """Status and place. Only a paper ticket that is there lies somewhere."""
    status = data.get("status")
    if status not in STATUSES:
        raise ApiError(400, "Ungültige Anfrage")
    return status, clean_text(data.get("place"), 200) if status == "here" else ""


def new_file(data: bytes, kind: str | None, filename: str | None) -> TicketFile:
    """Check an upload; the type is decided by the content."""
    if kind not in KINDS:
        raise ApiError(400, "Ungültige Anfrage")
    if not data:
        raise ApiError(400, "Keine Datei")
    if len(data) > MAX_BYTES:
        raise ApiError(413, "Die Datei ist zu groß (höchstens 20 MB).")
    mime = PDF if kind == "entry" and data.startswith(b"%PDF-") else upload_mime(data)
    if not mime:
        formats = "ein PDF oder ein Bild" if kind == "entry" else "ein Bild"
        raise ApiError(400, f"Bitte {formats} (PNG, JPEG, WebP oder GIF) wählen.")
    return TicketFile(
        kind=kind, mime=mime, name=clean_text(filename, 120), size=len(data), data=data
    )


# ── Reading ───────────────────────────────────────────────────────────────────


def load_tickets(s: Session, user_id: str, eid: str | None = None) -> dict[str, dict[str, dict]]:
    """The account's own tickets: event id → concert id → ticket. Never reads the
    content of the files."""
    result: dict[str, dict[str, dict]] = {}

    def ticket(event_id: str, concert_id: str) -> dict:
        empty = {"status": "", "place": "", "files": []}
        return result.setdefault(event_id, {}).setdefault(concert_id, empty)

    rows = select(Ticket).where(Ticket.user_id == user_id)
    files = (
        select(
            TicketFile.event_id,
            TicketFile.concert_id,
            TicketFile.id,
            TicketFile.kind,
            TicketFile.name,
            TicketFile.mime,
            TicketFile.size,
        )
        .where(TicketFile.user_id == user_id)
        .order_by(TicketFile.created_at, TicketFile.id)
    )
    if eid is not None:
        rows = rows.where(Ticket.event_id == eid)
        files = files.where(TicketFile.event_id == eid)
    for row in s.exec(rows):
        ticket(row.event_id, row.concert_id).update(status=row.status, place=row.place)
    for event_id, concert_id, *values in s.exec(files):
        ticket(event_id, concert_id)["files"].append(
            dict(zip(("id", "kind", "name", "mime", "size"), values, strict=True))
        )
    return result


def read_file(file_id: str, user_id: str) -> tuple[bytes, str]:
    """Content and type of an own file. For anybody else it does not exist."""
    with db.session() as s:
        row = s.exec(
            select(TicketFile.data, TicketFile.mime).where(
                TicketFile.id == file_id, TicketFile.user_id == user_id
            )
        ).first()
    if not row:
        raise ApiError(404, "Datei nicht gefunden")
    return row[0], row[1]


# ── Writing ───────────────────────────────────────────────────────────────────


def save_ticket(
    s: Session, eid: str, user_id: str, concert_id: str, status: str, place: str
) -> None:
    if status:
        s.merge(
            Ticket(event_id=eid, user_id=user_id, concert_id=concert_id, status=status, place=place)
        )
    else:
        s.execute(
            delete(Ticket).where(
                Ticket.event_id == eid, Ticket.user_id == user_id, Ticket.concert_id == concert_id
            )
        )


def add_file(
    s: Session,
    eid: str,
    user_id: str,
    concert_id: str,
    file: TicketFile,
    replaces: str | None = None,
) -> None:
    """`replaces`: the own file of the same concert whose place the new one takes."""
    if replaces:
        old = s.exec(
            select(TicketFile).where(
                TicketFile.id == replaces,
                TicketFile.event_id == eid,
                TicketFile.user_id == user_id,
                TicketFile.concert_id == concert_id,
                TicketFile.kind == file.kind,
            )
        ).first()
        if not old:
            raise ApiError(404, "Datei nicht gefunden")
        file.created_at = old.created_at
        s.delete(old)
        s.flush()
    count = s.exec(
        select(func.count()).where(
            TicketFile.event_id == eid,
            TicketFile.user_id == user_id,
            TicketFile.concert_id == concert_id,
        )
    ).one()
    if count >= MAX_FILES:
        raise ApiError(400, f"Mehr als {MAX_FILES} Dateien pro Termin sind nicht möglich.")
    file.event_id, file.user_id, file.concert_id = eid, user_id, concert_id
    s.add(file)


def delete_file(file_id: str, user_id: str) -> None:
    with db.write_session() as s:
        deleted = s.execute(
            delete(TicketFile).where(TicketFile.id == file_id, TicketFile.user_id == user_id)
        ).rowcount
    if not deleted:
        raise ApiError(404, "Datei nicht gefunden")


def delete_tickets(s: Session, user_id: str, eid: str | None = None) -> None:
    """Everything of the account, or only what belongs to one event."""
    for model in (Ticket, TicketFile):
        query = delete(model).where(model.user_id == user_id)
        s.execute(query if eid is None else query.where(model.event_id == eid))


def move_tickets(
    s: Session, source_id: str, target_id: str, moved: dict[str, str], user_id: str | None = None
) -> None:
    """Move tickets, of one account or of all, to another event or to other concerts
    of the same one. `moved` maps the concert ids; others stay as they are. A status
    already in the target wins."""
    query = select(Ticket).where(Ticket.event_id == source_id)
    if user_id is not None:
        query = query.where(Ticket.user_id == user_id)
    for row in s.exec(query).all():
        key = target_id, row.user_id, moved.get(row.concert_id, row.concert_id)
        if key == (source_id, row.user_id, row.concert_id):
            continue
        if not s.get(Ticket, key):
            s.add(
                Ticket(
                    event_id=key[0],
                    user_id=key[1],
                    concert_id=key[2],
                    status=row.status,
                    place=row.place,
                )
            )
        s.delete(row)
        s.flush()

    files = select(TicketFile.id, TicketFile.concert_id).where(TicketFile.event_id == source_id)
    if user_id is not None:
        files = files.where(TicketFile.user_id == user_id)
    for file_id, concert_id in s.exec(files).all():
        s.execute(
            update(TicketFile)
            .where(TicketFile.id == file_id)
            .values(event_id=target_id, concert_id=moved.get(concert_id, concert_id))
        )


def follow_concerts(s: Session, eid: str, before: Iterable[str], after: Iterable[str]) -> None:
    """After an edit, take along what belonged to the only date of an event that was
    turned from a tour into a festival or back."""
    before, after = list(before), list(after)
    if len(after) == 1 and ("" in before) != ("" in after):
        move_tickets(s, eid, eid, {cid: after[0] for cid in before})
