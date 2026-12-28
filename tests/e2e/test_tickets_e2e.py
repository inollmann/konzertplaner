"""The own ticket in a real browser: note it, add files, open them without a server."""

import io
import re
from datetime import date, timedelta

import pytest
from PIL import Image
from playwright.sync_api import expect

pytestmark = pytest.mark.e2e


def _png():
    out = io.BytesIO()
    Image.new("RGB", (40, 30), "teal").save(out, "PNG")
    return out.getvalue()


def _photo():
    """A light ticket (240 × 100) on a dark table."""
    out = io.BytesIO()
    image = Image.new("RGB", (400, 300), (60, 40, 30))
    image.paste((240, 238, 230), (80, 100, 320, 200))
    image.save(out, "PNG")
    return out.getvalue()


def test_paper_ticket_and_entry_without_server(page, live_server):
    page.request.post(
        f"{live_server}/api/events",
        data={
            "event_type": "festival",
            "name": "Testfest",
            "city": "Köln",
            "date": (date.today() + timedelta(days=3)).isoformat(),
            "tags": ["tickets"],
        },
    )
    page.goto(live_server)
    page.locator("#event-list .event-card").click()
    page.get_by_role("button", name="Ticket festhalten").click()
    page.get_by_label("Papierticket ist da").check()
    page.get_by_label("Wo liegt es?").fill("Schublade im Flur")
    image = {"name": "ticket.png", "mimeType": "image/png", "buffer": _png()}
    page.set_input_files("#my-ticket-photo-file", {**image, "buffer": _photo()})
    page.locator('.ticket-crop:not(.is-busy) [data-tc="accept"]').click()
    expect(page.locator("#my-ticket-photos img")).to_have_count(1)
    # Only the ticket is left of the photo.
    # Chrome 161 rejects img.decode() while a lazy image is still loading.
    photo = page.locator("#my-ticket-photos img")
    expect(photo).to_have_js_property("complete", True)
    width, height = photo.evaluate("img => [img.naturalWidth, img.naturalHeight]")
    assert width == pytest.approx(240, abs=8)
    assert height == pytest.approx(100, abs=8)

    # A later cut takes the place of the photo, cancelling changes nothing.
    before = page.locator("#my-ticket-photos img").get_attribute("src")
    page.locator("#my-ticket-photos").get_by_role("button", name="Zuschneiden").click()
    page.locator('.ticket-crop [data-tc="cancel"]').click()
    expect(page.locator("#my-ticket-photos img")).to_have_attribute("src", before)
    page.locator("#my-ticket-photos").get_by_role("button", name="Zuschneiden").click()
    page.locator('.ticket-crop:not(.is-busy) [data-tc="accept"]').click()
    expect(page.locator("#my-ticket-photos img")).not_to_have_attribute("src", before)
    expect(page.locator("#my-ticket-photos img")).to_have_count(1)

    page.set_input_files("#my-ticket-entry-file", image)
    expect(page.locator("#my-ticket-entries img")).to_have_count(1)
    page.locator("#my-ticket-modal .btn-save").click()
    expect(page.locator(".detail-ticket")).to_contain_text(
        "Papierticket ist da · Schublade im Flur"
    )

    # Everything needed is in the browser once the service worker has the app, too.
    page.wait_for_function(
        """async () => {
            const files = await (await caches.open('konzertplaner-tickets')).keys();
            return files.length === 2 && await caches.match('/')
                && await caches.match('/static/js/tickets.js');
        }"""
    )
    # Without a server: the page, its data and the ticket fail in the network.
    page.context.set_offline(True)
    page.reload()
    dialog = page.get_by_role("dialog", name="Meine Tickets")
    expect(dialog).to_contain_text("Der Server ist nicht erreichbar")
    expect(dialog).to_contain_text("Papierticket ist da · Schublade im Flur")
    dialog.get_by_role("button", name=re.compile("Ticket öffnen")).click()
    page.wait_for_function("() => document.getElementById('lightbox-img').naturalWidth === 40")
