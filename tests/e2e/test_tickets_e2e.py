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
    page.set_input_files("#my-ticket-photo-file", image)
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
