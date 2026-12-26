"""Catalogue without duplicates: name matching, automatic spelling, renaming, merging."""

import uuid

import pytest

from catalogue import Entry, Names, name_key, without_city


def names_with(*venues, artists=()):
    names = Names()
    for name in artists:
        names.register_artist(Entry(uuid.uuid4(), name))
    for name, city in venues:
        names.register_venue(Entry(uuid.uuid4(), name, city))
    return names


# ── Matching (pure) ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("a", "b", "same"),
    [
        ("Die Ärzte", "die  ÄRZTE ", True),
        ("Die Ärzte", "Die A\u0308rzte", True),  # composed / decomposed
        ("Straße", "STRASSE", True),
        ("\ufb01nal", "final", True),
        ("Band", "Bänd", False),
        ("The Band", "Band", False),
    ],
)
def test_name_key(a, b, same):
    assert (name_key(a) == name_key(b)) == same


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("palladium köln", "palladium"),
        ("palladium, köln", "palladium"),
        ("palladium - köln", "palladium"),
        ("palladium/köln", "palladium"),
        ("palladium (köln)", "palladium"),
        ("palladium(köln)", "palladium"),
        ("köln palladium", "palladium"),
        ("köln, palladium", "palladium"),
        ("(köln) palladium", "palladium"),
        ("kölnarena", ""),
        ("neuköln", ""),
        ("köln", ""),
        ("(köln)", ""),
        ("palladium", ""),
        ("halle köln süd", ""),
    ],
)
def test_without_city(name, expected):
    assert without_city(name, "köln") == expected


@pytest.mark.parametrize(
    ("name", "city"),
    [
        ("Palladium", "Köln"),
        ("PALLADIUM ", " köln"),
        ("Palladium Köln", "Köln"),
        ("Palladium, Köln", "Köln"),
        ("Köln Palladium", "KÖLN"),
        ("Palladium (Köln)", "Köln"),
        ("Palladium Köln", ""),
        ("palladium (köln)", ""),
    ],
)
def test_means_the_existing_venue(name, city):
    names = names_with(("Palladium", "Köln"))
    assert names.venue(name, city) == ("Palladium", "Köln")
    assert names.added_venues == []


@pytest.mark.parametrize(
    ("name", "city", "expected"),
    [
        ("Stadthalle Köln", "Köln", ("Stadthalle Köln", "Köln")),
        ("Kölnarena", "Köln", ("Kölnarena", "Köln")),
        ("Palladium", "Wien", ("Palladium", "Wien")),
        ("Palladium Köln", "Wien", ("Palladium Köln", "Wien")),
        ("Palladium", "", ("Palladium", "")),
        ("Neues  Haus", "KÖLN", ("Neues Haus", "Köln")),  # known city
        ("", "köln", ("", "Köln")),
        ("", "", ("", "")),
    ],
)
def test_stays_a_venue_of_its_own(name, city, expected):
    names = names_with(("Palladium", "Köln"))
    assert names.venue(name, city) == expected
    assert len(names.added_venues) == bool(expected[0])


def test_city_in_the_existing_name():
    names = names_with(("Stadthalle Köln", "Köln"))
    assert names.venue("Stadthalle", "Köln") == ("Stadthalle Köln", "Köln")
    assert names.venue("stadthalle köln", "") == ("Stadthalle Köln", "Köln")
    assert names.venue("Stadthalle", "Wien") == ("Stadthalle", "Wien")


def test_ambiguous_match_without_a_city():
    names = names_with(("Halle", "Frankfurt"), ("Frankfurt Halle", "Oder"), ("Halle", "Main"))
    # "Main" and "Frankfurt" both fit.
    assert names.venue("Frankfurt Halle Main", "") == ("Frankfurt Halle Main", "")
    names = names_with(("Arena", "Bonn"), ("Bonn Arena", "Köln"))
    assert names.venue("Bonn Arena Köln", "") == ("Bonn Arena", "Köln")


def test_artists():
    names = names_with(artists=["Die Ärzte", "AC/DC"])
    assert names.artist(" die ärzte") == "Die Ärzte"
    assert names.artist("ACDC") == "ACDC"
    assert names.artist("acdc") == "ACDC"
    assert [e.name for e in names.added_artists] == ["ACDC"]


# ── Writing events ────────────────────────────────────────────────────────────


def concert(venue="Palladium", city="Köln", **fields):
    return {"date": "2026-09-01", "city": city, "venue": venue, **fields}


def tour(client, *concerts, artist=("Band",), **fields):
    body = {"event_type": "tour", "artist": list(artist), "concerts": list(concerts), **fields}
    resp = client.post("/api/events", json=body)
    assert resp.status_code == 201
    return resp.get_json()


def catalogue(client, kind="artists"):
    return {e["name"]: e for e in client.get(f"/api/{kind}").get_json()}


def test_events_take_the_existing_spelling(client):
    tour(client, concert(), artist=["Band"], support=["Op"])
    ev = tour(
        client,
        concert("Palladium Köln", "KÖLN", support_present=["OP", "op", "Neu"]),
        artist=["BAND", "band "],
        support=["OP", "Neu", "neu"],
    )
    assert (ev["artist"], ev["support"]) == (["Band"], ["Op", "Neu"])
    c = ev["concerts"][0]
    assert (c["venue"], c["city"], c["support_present"]) == ("Palladium", "Köln", ["Op", "Neu"])
    assert list(catalogue(client)) == ["Band", "Neu", "Op"]
    assert list(catalogue(client, "venues-catalogue")) == ["Palladium"]

    fest = {"event_type": "festival", "name": "F", "bands_to_watch": ["band", "BAND"]}
    ev = client.post("/api/events", json=fest).get_json()
    assert ev["bands_to_watch"] == ["Band"]
    url = f"/api/events/{ev['id']}"
    ev = client.put(url, json={"venue": "Köln, Palladium"}).get_json()
    assert (ev["venue"], ev["city"]) == ("Palladium", "Köln")


# ── Editing the catalogue ─────────────────────────────────────────────────────


def test_posting_an_existing_entry_returns_it(client):
    first = client.post("/api/artists", json={"name": "Band", "eventim_id": "1"}).get_json()
    body = {"name": "BAND", "eventim_id": "2", "eventim_name": "B", "followed": True}
    resp = client.post("/api/artists", json=body)
    assert resp.status_code == 200
    changes = {"eventim_name": "B", "followed": True}
    assert resp.get_json() == {**first, **changes}  # only empty fields are filled
    client.post("/api/artists", json={"name": "band", "followed": False})
    assert catalogue(client)["Band"]["followed"] is True

    hall = client.post("/api/venues-catalogue", json={"name": "Palladium", "city": "Köln"})
    again = client.post("/api/venues-catalogue", json={"name": "Palladium Köln", "city": "köln"})
    assert (hall.status_code, again.status_code) == (201, 200)
    assert hall.get_json() == again.get_json()


def test_renaming_updates_events_and_ratings(accounts):
    bob = accounts.join("bob")
    ev = tour(bob, concert(support_present=["Alt"]), artist=["Alt"], support=["Alt", "Op"])
    other = tour(accounts.admin, concert(), artist=["Op"])
    bob.put("/api/kv/ratings", json={ev["id"]: {"Alt": 8, "Op": 3}})
    aid = catalogue(bob)["Alt"]["id"]
    url = f"/api/artists/{aid}"
    assert accounts.admin.put(url, json={"name": "OP"}).status_code == 409
    assert accounts.admin.put(url, json={"name": " "}).status_code == 400
    assert accounts.admin.put(url, json={"name": "Neu"}).status_code == 200
    (after,) = bob.get("/api/events").get_json()
    assert (after["artist"], after["support"]) == (["Neu"], ["Neu", "Op"])
    assert after["concerts"][0]["support_present"] == ["Neu"]
    assert after["rev"] > ev["rev"]
    assert bob.get("/api/kv/ratings").get_json() == {ev["id"]: {"Neu": 8, "Op": 3}}
    assert accounts.admin.get("/api/events").get_json()[0]["rev"] == other["rev"]

    vid = catalogue(bob, "venues-catalogue")["Palladium"]["id"]
    url = f"/api/venues-catalogue/{vid}"
    assert bob.put(url, json={"name": "palladium"}).status_code == 200  # only the casing
    assert bob.put(url, json={"name": "Halle", "city": "Wien"}).status_code == 200
    c = bob.get("/api/events").get_json()[0]["concerts"][0]
    assert (c["venue"], c["city"]) == ("Halle", "Wien")
    tour(bob, concert("Palladium", "Köln"))
    assert bob.put(url, json={"name": "Palladium Köln", "city": "Köln"}).status_code == 409


# ── Merging ───────────────────────────────────────────────────────────────────


def add_duplicates(*rows):
    """Duplicates from before 0.5.0 (cannot be created through the API)."""
    import db

    with db.session() as s:
        s.add_all(rows)
        s.commit()


def test_merging_artists(accounts):
    import db
    from models import ArtistRow, EventRow

    admin, bob = accounts.admin, accounts.join("bob")
    ev = tour(bob, concert(support_present=["Band"]), artist=["Band"], support=["Op"])
    old = uuid.uuid4()
    add_duplicates(ArtistRow(id=old, name="BAND", eventim_id="7"))
    with db.session() as s:  # an event that still uses the other spelling
        row = s.get(EventRow, ev["id"])
        row.attrs = {**row.attrs, "support": ["BAND", "Op"]}
        s.commit()
    bob.put(f"/api/artists/{old}", json={"followed": True})
    ratings = {ev["id"]: {"Band": None, "BAND": 9, "Op": 2}, "x": {"Band": 1, "BAND": 5}}
    with db.write_session() as s:
        s.merge(db.UserKv(user_id=accounts.ids["bob"], key="ratings", value=ratings))

    (group,) = admin.get("/api/catalogue/duplicates").get_json()
    keep = catalogue(admin)["Band"]["id"]
    assert (group["kind"], group["keep"]) == ("artist", keep)
    assert [(i["name"], i["event_count"], i["logo"]) for i in group["items"]] == [
        ("Band", 1, None),
        ("BAND", 1, None),
    ]
    body = {"kind": "artist", "keep": keep, "remove": [str(old)]}
    for bad in ({"kind": "x"}, {"remove": []}, {"remove": [keep]}, {"keep": 1}):
        assert admin.post("/api/catalogue/merge", json={**body, **bad}).status_code == 400
    unknown = {**body, "remove": [str(uuid.uuid4())]}
    assert admin.post("/api/catalogue/merge", json=unknown).status_code == 404
    assert bob.post("/api/catalogue/merge", json=body).status_code == 403
    assert admin.post("/api/catalogue/merge", json=body).status_code == 200

    assert admin.get("/api/catalogue/duplicates").get_json() == []
    band = catalogue(bob)["Band"]
    assert (band["followed"], band["eventim_id"]) == (True, "7")
    assert set(catalogue(bob)) == {"Band", "Op"}
    (after,) = bob.get("/api/events").get_json()
    assert after["support"] == ["Band", "Op"]
    merged = {ev["id"]: {"Band": 9, "Op": 2}, "x": {"Band": 1}}
    assert bob.get("/api/kv/ratings").get_json() == merged


def test_merged_names_stay_replaced(accounts):
    """A device with old data, or somebody typing the old name again."""
    from models import ArtistRow, VenueRow

    admin = accounts.admin
    ev = tour(admin, concert(), artist=["Band"])
    old_artist, old_venue = uuid.uuid4(), uuid.uuid4()
    add_duplicates(
        ArtistRow(id=old_artist, name="Die Band"),
        VenueRow(id=old_venue, name="E-Werk", city="Köln"),
    )
    ids = {name: e["id"] for name, e in catalogue(admin).items()}
    ids |= {name: e["id"] for name, e in catalogue(admin, "venues-catalogue").items()}
    for kind, keep, remove in (
        ("artist", ids["Band"], old_artist),
        ("venue", ids["Palladium"], old_venue),
    ):
        body = {"kind": kind, "keep": keep, "remove": [str(remove)]}
        assert admin.post("/api/catalogue/merge", json=body).status_code == 200
    again = tour(admin, concert("E-Werk Köln"), artist=["die band"])
    assert again["artist"] == ["Band"]
    assert again["concerts"][0]["venue"] == "Palladium"
    admin.put("/api/kv/ratings", json={ev["id"]: {"Die Band": 6}, "x": 1})
    assert admin.get("/api/kv/ratings").get_json() == {ev["id"]: {"Band": 6}, "x": 1}
    # The old name is free again once the entry is gone.
    admin.delete(f"/api/artists/{ids['Band']}")
    assert client_post_status(admin, "Die Band") == 201


def client_post_status(client, name):
    return client.post("/api/artists", json={"name": name}).status_code


def test_merging_venues(accounts):
    from models import VenueRow

    admin = accounts.admin
    tour(admin, concert())
    add_duplicates(
        VenueRow(name="Palladium Köln", city="KÖLN"),
        VenueRow(name="palladium köln", city=""),
        VenueRow(name="Palladium", city="Wien"),
    )
    (group,) = admin.get("/api/catalogue/duplicates").get_json()
    assert [i["name"] for i in group["items"]][0] == "Palladium"
    assert {i["city"] for i in group["items"]} == {"Köln", "KÖLN", ""}
    remove = [i["id"] for i in group["items"][1:]]
    # The admin may prefer another spelling than the suggested one.
    body = {"kind": "venue", "keep": remove[0], "remove": [group["keep"], remove[1]]}
    assert admin.post("/api/catalogue/merge", json=body).status_code == 200
    assert admin.get("/api/catalogue/duplicates").get_json() == []
    c = admin.get("/api/events").get_json()[0]["concerts"][0]
    kept = next(i for i in group["items"] if i["id"] == remove[0])
    assert (c["venue"], c["city"]) == (kept["name"], kept["city"])


# ── Storage ───────────────────────────────────────────────────────────────────


def test_storage(accounts):
    import io

    bob = accounts.join("bob")
    tour(bob, concert())
    logo = {"logo": (io.BytesIO(b"GIF89a"), "l.png")}
    bob.post("/api/upload-logo", data=logo)
    info = accounts.admin.get("/api/admin/storage").get_json()
    assert info["images"] == {"count": 1, "bytes": 6} == info["unused_images"]
    assert (info["free_bytes"], info["copies"]) == (None, [])  # in memory
    account = next(a for a in info["accounts"] if a["name"] == "Bob")
    assert account == {
        "id": accounts.ids["bob"],
        "name": "Bob",
        "avatar": None,
        "events": 1,
        "images": 1,
        "image_bytes": 6,
    }


def test_storage_of_a_database_file(tmp_path, monkeypatch):
    import db
    import upgrade

    engine = db._make_engine(f"sqlite:///{tmp_path / 'x.db'}")
    monkeypatch.setattr(db, "engine", engine)
    upgrade.init_db()
    (tmp_path / "x-vor-0.4.0.db").write_bytes(b"123")
    (tmp_path / "y-vor-0.4.0.db").write_bytes(b"123")
    info = db.storage_info()
    engine.dispose()
    assert info["total_bytes"] > 4096
    assert info["free_bytes"] > 0
    assert info["copies"] == [{"name": "x-vor-0.4.0.db", "bytes": 3}]


def test_single_ratings_do_not_overwrite_others(accounts):
    bob = accounts.join("bob")
    ev = tour(bob, concert(support_present=["Op"]), artist=["Alt"], support=["Op"])
    url, eid = "/api/kv/ratings", ev["id"]
    assert bob.patch(url, json={eid: {"Alt": 8}}).status_code == 200  # nothing stored yet
    bob.patch(url, json={eid: {"Op": 3}, "x": {"B": 1}})
    assert bob.get(url).get_json() == {eid: {"Alt": 8, "Op": 3}, "x": {"B": 1}}
    bob.patch(url, json={eid: {"Op": None}, "x": {"B": 2}})
    assert bob.get(url).get_json() == {eid: {"Alt": 8}, "x": {"B": 2}}
    assert accounts.admin.get(url).status_code == 404
    # A device that still uses the old name changes the same rating.
    artist = catalogue(bob)["Alt"]["id"]
    accounts.admin.put(f"/api/artists/{artist}", json={"name": "Neu"})
    for body in ([], {eid: 5}, {eid: None}):
        assert bob.patch(url, json=body).status_code == 400
    assert bob.get(url).get_json() == {eid: {"Neu": 8}, "x": {"B": 2}}


def test_single_rating_under_a_merged_name(client):
    ev = tour(client, concert(), artist=["Band"])
    client.put("/api/kv/ratings", json={ev["id"]: {"Band": 6}})
    client.patch("/api/kv/ratings", json={ev["id"]: {"BAND": 9}})
    assert client.get("/api/kv/ratings").get_json() == {ev["id"]: {"Band": 9}}
    client.patch("/api/kv/ratings", json={ev["id"]: {"BAND": None}})
    assert client.get("/api/kv/ratings").get_json() == {ev["id"]: {}}


def test_favourite_notifications_are_a_list(client):
    url = "/api/kv/notifications"
    assert client.put(url, json=[{"id": "a", "read": True}]).status_code == 200
    assert client.get(url).get_json() == [{"id": "a", "read": True}]
    assert client.put(url, json={"a": 1}).status_code == 400
    assert client.put("/api/kv/ratings", json=[]).status_code == 400
