"""`Concert.no_support`: explicitly no support act at a date of a tour with supports."""

import pytest

import db
from models import EventRow

CONCERT = {
    "id": "c1",
    "date": "2026-09-01",
    "city": "Köln",
    "venue": "Palladium",
    "support_present": [],
}
NOBODY = {**CONCERT, "no_support": True}


def tour(client, *concerts, support=("Op",)):
    body = {"artist": ["Band"], "support": list(support), "concerts": list(concerts)}
    resp = client.post("/api/events", json=body)
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


def edit(client, ev, **fields):
    resp = client.put(f"/api/events/{ev['id']}", json=fields)
    assert resp.status_code == 200, resp.get_json()
    return resp.get_json()


def flags(ev):
    return [c["no_support"] for c in ev["concerts"]]


def test_stored_only_when_set(client):
    ev = tour(client, NOBODY, {**CONCERT, "id": "c2"})
    assert flags(ev) == flags(client.get("/api/events").get_json()[0]) == [True, False]
    with db.session() as s:
        stored = s.get_one(EventRow, ev["id"]).attrs["concerts"]
    assert ["no_support" in c for c in stored] == [True, False]


@pytest.mark.parametrize("value", [1, "true", None, [True]])
def test_only_real_booleans_count(client, value):
    assert flags(tour(client, {**CONCERT, "no_support": value})) == [False]


def test_dropped_when_contradicted_or_without_supports(client):
    assert flags(tour(client, {**NOBODY, "support_present": ["Op"]})) == [False]
    assert flags(tour(client, NOBODY, support=())) == [False]


def test_support_present_may_be_omitted(client):
    ev = tour(client, {k: v for k, v in NOBODY.items() if k != "support_present"})
    assert (flags(ev), ev["concerts"][0]["support_present"]) == ([True], [])


def test_survives_an_edit_by_an_older_client(client):
    ev = tour(client, NOBODY)
    assert flags(edit(client, ev, concerts=[{**CONCERT, "venue": "Anderswo"}])) == [True]
    assert flags(edit(client, ev, concerts=[{**CONCERT, "support_present": ["Op"]}])) == [False]


def test_removed_explicitly_or_with_the_last_support(client):
    ev = tour(client, NOBODY)
    assert flags(edit(client, ev, concerts=[{**CONCERT, "no_support": False}])) == [False]
    assert flags(edit(client, ev, concerts=[NOBODY])) == [True]
    assert flags(edit(client, ev, support=[])) == [False]
    assert flags(edit(client, ev, support=["Neu"])) == [False]


def test_merge_fills_the_gap_but_never_contradicts(accounts):
    ann = accounts.join("ann")
    days = ["2026-09-01", "2026-09-02", "2026-09-03"]
    target = tour(
        ann,
        {**CONCERT, "date": days[0]},
        {**CONCERT, "id": "c2", "date": days[1], "support_present": ["Op"]},
    )
    source = tour(ann, *({**NOBODY, "id": f"x{i}", "date": d} for i, d in enumerate(days)))
    resp = ann.post(f"/api/events/{target['id']}/merge", json={"from": source["id"]})
    assert flags(resp.get_json()) == [True, False, True]


def test_merge_into_a_tour_without_supports(accounts):
    ann = accounts.join("ann")
    target = tour(ann, CONCERT, support=())
    source = tour(ann, {**NOBODY, "id": "x1"})
    resp = ann.post(f"/api/events/{target['id']}/merge", json={"from": source["id"]})
    assert flags(resp.get_json()) == [False]


def test_conversion_to_festival_and_back(client):
    ev = tour(client, NOBODY)
    edit(client, ev, event_type="festival", name="X", date="2026-09-01")
    back = edit(client, ev, event_type="tour", artist=["X"], concerts=[CONCERT])
    assert flags(back) == [False]
