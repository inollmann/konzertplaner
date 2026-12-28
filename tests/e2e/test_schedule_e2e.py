"""The schedule of a festival in a real browser: enter it, choose acts, see overlaps."""

import re

import pytest
from playwright.sync_api import expect

pytestmark = pytest.mark.e2e

EVENT = {
    "event_type": "festival",
    "name": "Testfest",
    "city": "Köln",
    "date": "2099-06-05",
    "end_date": "2099-06-06",
}


def _add_act(page, stage, band, start, end):
    """Add a stage with one act."""
    page.get_by_role("button", name="Bühne hinzufügen").click()
    group = page.locator(".schedule-group").last
    group.locator('[data-field="stage"]').fill(stage)
    group.locator('[data-field="band"]').fill(band)
    group.locator('[data-field="start"]').fill(start)
    group.locator('[data-field="end"]').fill(end)


def test_enter_schedule_and_pick_overlapping_acts(page, live_server):
    page.request.post(f"{live_server}/api/events", data=EVENT)
    page.goto(live_server)
    page.locator("#event-list .event-card").click()
    page.get_by_role("button", name="Spielplan anlegen").click()
    _add_act(page, "Park", "Erste Band", "17:00", "1800")
    _add_act(page, "Zelt", "Zweite Band", "17:30", "18:30")
    page.locator("#schedule-save").click()

    dialog = page.get_by_role("dialog", name="Spielplan: Testfest")
    for band in ("Erste Band", "Zweite Band"):
        act = dialog.get_by_role("button", name=re.compile(f"^{band}"))
        act.click()
        expect(act).to_have_attribute("aria-pressed", "true")
    hint = "Erste Band und Zweite Band überschneiden sich von 17:30 bis 18:00 Uhr."
    expect(dialog.get_by_role("status")).to_contain_text(hint)
    page.wait_for_function("() => getEvent(state.openDetailId).schedule_picks.length === 2")

    page.reload()
    page.locator("#event-list .event-card").click()
    expect(page.locator(".detail-schedule")).to_contain_text(hint)
    expect(page.locator(".detail-schedule li b")).to_have_text(["Erste Band", "Zweite Band"])
