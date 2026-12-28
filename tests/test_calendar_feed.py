"""Calendar subscription: contents of the feed, its secret link and who may use it."""

import pytest

from calendar_feed import _escape, _fold, _when

API = "/api/account/calendar"


def tour(client, *concerts, **fields):
    data = {"event_type": "tour", "artist": ["Testband"], "tour_name": "Tour"} | fields
    data["concerts"] = [
        {"city": "Köln", "venue": "Halle", "tags": ["tickets"]} | c for c in concerts
    ]
    response = client.post("/api/events", json=data)
    assert response.status_code in (200, 201), response.get_json()
    return response.get_json()


def festival(client, **fields):
    data = {"event_type": "festival", "name": "Fest", "tags": ["tickets"]} | fields
    return client.post("/api/events", json=data).get_json()


def create(client):
    return client.post(API).get_json()["url"]


def entries(anonymous, url):
    """The entries as {property: value}, after joining folded lines."""
    response = anonymous.get(url)
    assert response.status_code == 200
    text = response.get_data(as_text=True)
    assert all(len(line.encode()) <= 75 for line in text.split("\r\n"))
    found = []
    for line in text.replace("\r\n ", "").split("\r\n"):
        if line == "BEGIN:VEVENT":
            found.append({})
        elif found and ":" in line:
            key, value = line.split(":", 1)
            found[-1].setdefault(key, value)
    return found


# ── Contents ──────────────────────────────────────────────────────────────────


def test_concert_with_and_without_time(accounts, app):
    ev = tour(
        accounts.admin,
        {"date": "2027-07-01", "time": "20:00", "support_present": ["Vorband"]},
        {"date": "2027-01-10"},
    )
    summer, winter = entries(app.test_client(), create(accounts.admin))
    assert summer["UID"] == f"concert-{ev['concerts'][0]['id']}@konzertplaner"
    assert (summer["DTSTART"], summer["DTEND"]) == ("20270701T180000Z", "20270701T210000Z")
    assert summer["SUMMARY"] == "Testband – Tour"
    assert summer["LOCATION"] == "Halle\\, Köln"
    assert summer["DESCRIPTION"] == "Tickets gekauft\\nBeginn: 20:00\\nSupport: Vorband"
    assert (summer["STATUS"], summer["TRANSP"]) == ("CONFIRMED", "OPAQUE")
    assert (winter["DTSTART;VALUE=DATE"], winter["DTEND;VALUE=DATE"]) == ("20270110", "20270111")


def test_festival_covers_its_last_day(accounts, app):
    festival(accounts.admin, date="2027-08-06", end_date="2027-08-08", time="14:00")
    (entry,) = entries(app.test_client(), create(accounts.admin))
    assert entry["DTSTART;VALUE=DATE"] == "20270806"
    assert entry["DTEND;VALUE=DATE"] == "20270809"
    assert "Beginn: 14:00" in entry["DESCRIPTION"]


@pytest.mark.parametrize("time", ["abends", "24:00", "", None])
def test_unusable_time_gives_a_whole_day(time):
    assert _when("2027-07-01", None, time)[0] == "DTSTART;VALUE=DATE:20270701"


def test_duration_on_the_night_of_the_clock_change():
    assert _when("2027-03-27", None, "23:30") == [
        "DTSTART:20270327T223000Z",
        "DTEND:20270328T013000Z",
    ]


def test_date_at_the_end_of_time_does_not_break_the_calendar(accounts, app):
    festival(accounts.admin, date="9999-12-31")
    festival(accounts.admin, date="2027-08-06")
    assert len(entries(app.test_client(), create(accounts.admin))) == 1


def test_text_cannot_add_lines(accounts, app):
    assert _escape("a\\b;c,d\r\ne\rf") == "a\\\\b\\;c\\,d\\ne f"
    folded = _fold("SUMMARY:" + "ü" * 100)
    assert folded.replace("\r\n ", "") == "SUMMARY:" + "ü" * 100
    festival(accounts.admin, name="X\r\nEND:VCALENDAR", date="2027-08-06")
    body = app.test_client().get(create(accounts.admin)).get_data(as_text=True)
    assert body.count("\r\nEND:VCALENDAR") == 1


def test_choice_of_dates_goes_by_the_tag_of_each_concert(accounts, app):
    tour(
        accounts.admin,
        {"date": "2027-07-01", "tags": ["tickets"]},
        {"date": "2027-07-02", "tags": ["watchlist"]},
        {"date": "2027-07-03", "tags": []},
        {"date": ""},
    )
    url = create(accounts.admin)

    def days():
        return [e["DTSTART;VALUE=DATE"][-1] for e in entries(app.test_client(), url)]

    assert days() == ["1", "2"]
    kinds = accounts.admin.patch(API, json={"watchlist": False, "untagged": True}).get_json()
    assert kinds == {"url": url, "kinds": {"tickets": True, "watchlist": False, "untagged": True}}
    assert days() == ["1", "3"]


def test_changes_appear_and_private_texts_do_not(accounts, app):
    ev = festival(accounts.admin, date="2027-08-06", comment="Geheim A", note="Geheim B")
    url = create(accounts.admin)
    accounts.admin.put(f"/api/events/{ev['id']}", json={"date": "2027-08-07"})
    body = app.test_client().get(url).get_data(as_text=True)
    assert "20270807" in body and "Geheim" not in body


# ── Link ──────────────────────────────────────────────────────────────────────


def test_link_contains_only_the_own_events(accounts, app):
    bob = accounts.join("bob")
    festival(accounts.admin, name="Admins Fest", date="2027-08-06")
    festival(bob, name="Bobs Fest", date="2027-08-06")
    assert [e["SUMMARY"] for e in entries(app.test_client(), create(bob))] == ["Bobs Fest"]
    assert accounts.admin.get(API).get_json() == {"url": None, "kinds": None}


def test_new_link_ends_the_old_one_and_keeps_the_choice(accounts, app):
    anonymous = app.test_client()
    old = create(accounts.admin)
    accounts.admin.patch(API, json={"untagged": True})
    new = accounts.admin.post(API).get_json()
    assert new["kinds"]["untagged"] is True
    assert (anonymous.get(old).status_code, anonymous.get(new["url"]).status_code) == (404, 200)
    accounts.admin.delete(API)
    assert anonymous.get(new["url"]).status_code == 404


def test_link_gives_access_to_nothing_else(accounts, app):
    anonymous = app.test_client()
    response = anonymous.get(create(accounts.admin))
    assert response.mimetype == "text/calendar"
    assert response.headers["Cache-Control"] == "no-store"
    assert response.headers["Referrer-Policy"] == "no-referrer"
    assert "Set-Cookie" not in response.headers
    assert anonymous.get("/api/events").status_code == 401
    assert anonymous.get(API).status_code == 401
    assert anonymous.get("/calendar/falsch.ics").status_code == 404


def test_disabled_and_deleted_accounts(accounts, app):
    bob, anonymous = accounts.join("bob"), app.test_client()
    url, user = create(bob), f"/api/users/{accounts.ids['bob']}"
    accounts.admin.put(user, json={"disabled": True})
    assert anonymous.get(url).status_code == 404
    accounts.admin.put(user, json={"disabled": False})
    assert anonymous.get(url).status_code == 200
    accounts.admin.delete(user)
    assert anonymous.get(url).status_code == 404


def test_invalid_requests(accounts, client):
    assert accounts.admin.patch(API, json={"tickets": True}).status_code == 404
    create(accounts.admin)
    assert accounts.admin.patch(API, json={"tickets": "ja"}).status_code == 400
    assert accounts.admin.patch(API, json={"token": True}).status_code == 400


def test_not_available_without_a_login(client):
    assert client.post(API).status_code == 400
    assert client.get("/api/auth/status").get_json()["features"]["calendar"] is False
