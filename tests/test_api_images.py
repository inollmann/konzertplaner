import io
import uuid
from datetime import timedelta

import pytest
from sqlalchemy import Uuid, event
from sqlmodel import SQLModel, select, update

import db
import main
import upgrade
from models import AppSecretRow, ArtistRow, EventRow, Image, User


def test_upload_poster_success(client):
    resp = client.post(
        "/api/upload-poster",
        data={
            "poster": (io.BytesIO(b"\x89PNG\r\n\x1a\n fakepng"), "test.png"),
        },
        content_type="multipart/form-data",
    )
    assert resp.status_code == 200
    data = resp.get_json()
    assert "id" in data
    uuid.UUID(data["id"])


def test_upload_poster_no_file(client):
    resp = client.post("/api/upload-poster", data={}, content_type="multipart/form-data")
    assert resp.status_code == 400
    assert resp.get_json() == {"error": "Keine Datei"}


def upload(client, content, filename="x.png", path="/api/upload-poster", field="poster"):
    return client.post(path, data={field: (io.BytesIO(content), filename)})


@pytest.mark.parametrize(
    "path, field",
    [
        ("/api/upload-poster", "poster"),
        ("/api/upload-logo", "logo"),
        ("/api/upload-festival-logo", "logo"),
    ],
)
@pytest.mark.parametrize("content", [b"hello", b"<svg xmlns='x'/>", b"<html>", b"BM123456789012"])
def test_upload_refuses_other_content(client, path, field, content):
    """Whatever the file calls itself."""
    resp = upload(client, content, "bild.png", path, field)
    assert resp.status_code == 400
    assert resp.get_json() == {"error": "Bitte ein Bild im Format PNG, JPEG, WebP oder GIF wählen."}


@pytest.mark.parametrize(
    "content, mime",
    [
        (b"\x89PNG\r\n\x1a\n", "image/png"),
        (b"\xff\xd8\xff\xe0", "image/jpeg"),
        (b"RIFF\0\0\0\0WEBPVP8 ", "image/webp"),
        (b"GIF89a", "image/gif"),
        (b"\0\0\0\x20ftypavif", "image/avif"),
    ],
)
def test_type_follows_from_the_content(client, content, mime):
    for filename in ("a.png", "a.txt", "bild"):
        img_id = upload(client, content, filename).get_json()["id"]
        assert client.get(f"/api/img/{img_id}").mimetype == mime


def test_upload_size_limit(client, monkeypatch):
    monkeypatch.setattr(main, "MAX_IMAGE", 10)
    assert upload(client, b"GIF89a1234").status_code == 200
    resp = upload(client, b"GIF89a12345")
    assert resp.status_code == 413
    assert "zu groß" in resp.get_json()["error"]


def test_upload_logo_success(client):
    resp = client.post(
        "/api/upload-logo",
        data={
            "logo": (io.BytesIO(b"\x89PNG\r\n\x1a\n"), "logo.png"),
        },
        content_type="multipart/form-data",
    )
    assert resp.status_code == 200
    uuid.UUID(resp.get_json()["id"])


def test_upload_logo_with_type_photo(client):
    resp = client.post(
        "/api/upload-logo",
        data={
            "logo": (io.BytesIO(b"\x89PNG\r\n\x1a\n"), "photo.png"),
            "type": "photo",
        },
        content_type="multipart/form-data",
    )
    assert resp.status_code == 200
    uuid.UUID(resp.get_json()["id"])


def test_upload_logo_no_file(client):
    resp = client.post("/api/upload-logo", data={}, content_type="multipart/form-data")
    assert resp.status_code == 400
    assert resp.get_json() == {"error": "Keine Datei"}


def test_upload_festival_logo_success(client):
    resp = client.post(
        "/api/upload-festival-logo",
        data={
            "logo": (io.BytesIO(b"\x89PNG\r\n\x1a\n"), "fest.png"),
        },
        content_type="multipart/form-data",
    )
    assert resp.status_code == 200
    uuid.UUID(resp.get_json()["id"])


def test_upload_festival_logo_no_file(client):
    resp = client.post("/api/upload-festival-logo", data={}, content_type="multipart/form-data")
    assert resp.status_code == 400
    assert resp.get_json() == {"error": "Keine Datei"}


def test_serve_image(client):
    upload = client.post(
        "/api/upload-poster",
        data={
            "poster": (io.BytesIO(b"\x89PNG\r\n\x1a\n fakepng"), "test.png"),
        },
        content_type="multipart/form-data",
    )
    img_id = upload.get_json()["id"]
    resp = client.get(f"/api/img/{img_id}")
    assert resp.status_code == 200
    assert resp.data == b"\x89PNG\r\n\x1a\n fakepng"
    assert resp.mimetype == "image/png"


def test_serve_image_nonexistent(client):
    resp = client.get("/api/img/00000000-0000-0000-0000-000000000000")
    assert resp.status_code == 404


def test_serve_image_invalid_uuid(client):
    resp = client.get("/api/img/not-a-uuid")
    assert resp.status_code == 404


# ── Browser cache ─────────────────────────────────────────────────────────────


def test_images_are_revalidated_without_reading_them(accounts):
    bob, eve = accounts.join("bob"), accounts.join("eve")
    img = "/api/img/" + upload(bob, b"GIF89a").get_json()["id"]
    first = bob.get(img)
    assert first.headers["Cache-Control"] == "private, no-cache"
    # The cookie changes all the time, `Vary: Cookie` would defeat the cache.
    assert "Vary" not in first.headers and "Set-Cookie" not in first.headers

    statements = []
    listener = event.listens_for(db.engine, "before_cursor_execute")
    listener(log := lambda c, cur, statement, *a: statements.append(statement))
    try:
        again = bob.get(img, headers={"If-None-Match": first.headers["ETag"]})
        head = bob.head(img)
    finally:
        event.remove(db.engine, "before_cursor_execute", log)
    assert (again.status_code, again.data) == (304, b"")
    assert (head.status_code, head.content_length) == (200, 6)
    image_queries = [q for q in statements if "FROM images" in q]
    assert len(image_queries) == 2
    assert all("length(images.data)" in q for q in image_queries)

    # The next account on the same browser has the image in its cache as well.
    refused = eve.get(img, headers={"If-None-Match": first.headers["ETag"]})
    assert refused.status_code == 404


# ── Unused images ─────────────────────────────────────────────────────────────


@pytest.fixture
def clock(monkeypatch):
    """Moves `db.utcnow()` into the future."""

    class Clock:
        offset = timedelta()

    real = db.utcnow
    monkeypatch.setattr(db, "utcnow", lambda: real() + Clock.offset)
    return Clock


def image_ids():
    with db.session() as s:
        return {str(i) for i in s.exec(select(Image.id))}


def age_images():
    """All images are old, so that only their use protects them."""
    with db.session() as s:
        s.exec(update(Image).values(created_at=Image.created_at - timedelta(days=400)))
        s.commit()


def test_every_image_column_is_known():
    """A new column with a UUID must either be added to IMAGE_COLUMNS or here."""
    others = {
        ("images", "id"),
        ("artists", "id"),
        ("venues", "id"),
        ("catalogue_aliases", "target_id"),
        ("artist_follows", "artist_id"),
        ("tour_watch", "artist_id"),
    }
    uuids = {
        (table.name, column.name)
        for table in SQLModel.metadata.tables.values()
        for column in table.columns
        if isinstance(column.type, Uuid)
    }
    known = {(c.class_.__tablename__, c.key) for c in db.IMAGE_COLUMNS}
    assert uuids - others == known


def test_used_images_are_kept(client, clock):
    new = lambda: uuid.UUID(upload(client, b"GIF89a").get_json()["id"])  # noqa: E731
    used = {
        "tour poster": new(),
        "festival poster": new(),
        "festival logo": new(),
        "logo": new(),
        "photo": new(),
        "mono": new(),
        "avatar": new(),
    }
    unused = new()
    with db.session() as s:
        s.add(EventRow(id="t", poster_id=used["tour poster"], attrs={}))
        s.add(
            EventRow(
                id="f",
                event_type="festival",
                poster_id=used["festival poster"],
                logo_id=used["festival logo"],
                attrs={},
            )
        )
        s.add(ArtistRow(name="A", logo_id=used["logo"]))
        s.add(ArtistRow(name="B", photo_id=used["photo"]))
        s.add(ArtistRow(name="C", logo_mono_id=used["mono"]))
        s.add(ArtistRow(name="D"))  # all NULL
        s.exec(select(User)).first().avatar_id = used["avatar"]
        s.commit()
    age_images()
    assert db.storage_info()["unused_images"] == {"count": 1, "bytes": 6}
    assert db.delete_unused_images() == 0  # only noted
    clock.offset = timedelta(days=8)
    assert db.delete_unused_images() == 1
    assert image_ids() == {str(i) for i in used.values()}
    assert str(unused) not in image_ids()
    clock.offset = timedelta(days=800)
    assert db.delete_unused_images() == 0
    with db.session() as s:
        assert s.get_one(AppSecretRow, "unused_images").value == "{}"


def test_unused_images_stay_for_a_week(client, clock):
    upload(client, b"GIF89a")
    age_images()
    for days in (0, 3, 6.9):
        clock.offset = timedelta(days=days)
        assert db.delete_unused_images() == 0
    clock.offset = timedelta(days=7.1)
    assert db.delete_unused_images() == 1


def test_replaced_image_can_still_be_used_by_an_open_editor(client, clock):
    """The week starts when an image is no longer used, not with its upload."""
    old, new = (upload(client, b"GIF89a").get_json()["id"] for _ in range(2))
    event = client.post("/api/events", json={"artist": ["X"], "poster": old}).get_json()
    url = f"/api/events/{event['id']}"
    db.delete_unused_images()
    age_images()
    client.put(url, json={"poster": new})
    clock.offset = timedelta(days=30)
    assert db.delete_unused_images() == 0
    assert {old, new} <= image_ids()
    # Used again in the meantime: starts over the next time.
    client.put(url, json={"poster": old})
    clock.offset = timedelta(days=60)
    assert db.delete_unused_images() == 0
    client.put(url, json={"poster": new})
    assert db.delete_unused_images() == 0
    assert {old, new} <= image_ids()


def test_deleted_event_and_merged_artists(client, clock):
    """Images of the kept artist survive a merge, those of a deleted event go."""
    poster, logo = (upload(client, b"GIF89a").get_json()["id"] for _ in range(2))
    event = client.post("/api/events", json={"artist": ["X"], "poster": poster}).get_json()
    keep = client.post("/api/artists", json={"name": "Band"}).get_json()["id"]
    gone = client.post("/api/artists", json={"name": "Bandd", "logo": logo}).get_json()["id"]
    body = {"kind": "artist", "keep": keep, "remove": [gone]}
    assert client.post("/api/catalogue/merge", json=body).status_code == 200
    client.delete(f"/api/events/{event['id']}")
    age_images()
    db.delete_unused_images()
    clock.offset = timedelta(days=8)
    assert db.delete_unused_images() == 1
    assert image_ids() == {logo}


def test_tidying_runs_daily_and_never_fails(client, monkeypatch, capsys):
    calls = []
    monkeypatch.setattr(db, "delete_unused_images", lambda: calls.append(1) or 0)
    monkeypatch.setattr(db, "_tidied_at", None)
    now = 1000.0
    monkeypatch.setattr(db.time, "monotonic", lambda: now)
    upload(client, b"GIF89a")
    upload(client, b"GIF89a")
    assert len(calls) == 1
    now += 86401

    def fail():
        calls.append(1)
        raise ValueError

    monkeypatch.setattr(db, "delete_unused_images", fail)
    assert upload(client, b"GIF89a").status_code == 200
    assert len(calls) == 2
    assert "konnten nicht geprüft werden" in capsys.readouterr().out


def test_upgrade_does_not_delete_images(monkeypatch):
    """`init_db()` may still be converting references from an older version."""
    monkeypatch.setattr(db, "delete_unused_images", lambda: pytest.fail("too early"))
    monkeypatch.setattr(db, "_tidied_at", None)
    upgrade.init_db()
