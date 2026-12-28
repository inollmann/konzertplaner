"""End-to-end smoke tests driven through a real browser (Playwright).

These exercise the full stack: HTTP server → DB → Flask routes → static SPA
→ DOM rendering. All marked `@pytest.mark.e2e` so the default pytest run
(configured with `-m "not e2e"` in pyproject.toml) skips them; run explicitly
with `uv run pytest -m e2e`.
"""

from datetime import date, timedelta

import pytest
from playwright.sync_api import expect

pytestmark = pytest.mark.e2e

# The list only shows upcoming events.
FUTURE_DATE = (date.today() + timedelta(days=30)).isoformat()


def _goto(page, live_server):
    """Navigate to the app without waiting for external CDN resources."""
    page.goto(live_server, wait_until="domcontentloaded")


def test_app_loads(page, live_server):
    _goto(page, live_server)
    expect(page).to_have_title("Konzertplaner")
    expect(page.locator(".logo")).to_contain_text("KONZERT")
    for tab_name in ["Liste", "Kalender", "Karte", "Shows", "Favoriten"]:
        expect(page.get_by_role("button", name=tab_name, exact=True)).to_be_visible()


def test_fonts_come_from_the_own_server(page, live_server):
    requests = []
    page.on("request", lambda r: requests.append(r.url))
    page.goto(live_server)
    loaded = "document.fonts.ready.then(f => [...f].filter(x => x.status === 'loaded').length)"
    assert page.evaluate(loaded) >= 2
    assert page.evaluate("document.fonts.check('600 15px \"DM Sans\"', 'Köln')")
    assert page.evaluate("document.fonts.check('20px \"Bebas Neue\"', 'KONZERT')")
    assert [url for url in requests if not url.startswith((live_server, "data:", "blob:"))] == []


def test_phone_bar_does_not_cover_content(page, live_server):
    page.set_viewport_size({"width": 360, "height": 640})
    for i in range(6):
        page.request.post(
            f"{live_server}/api/events",
            data={
                "event_type": "festival",
                "name": f"Fest {i}",
                "city": "Köln",
                "date": FUTURE_DATE,
            },
        )
    _goto(page, live_server)
    last = page.locator("#event-list .event-card").last
    expect(last).to_be_visible()
    # Menu and bell are in the header here, in the rail on wide screens.
    expect(page.locator("header #notif-btn")).to_be_visible()
    page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)")
    card, bar = last.bounding_box(), page.locator("#tabs").bounding_box()
    assert card["y"] + card["height"] + 12 <= bar["y"]
    # The header stays in place even at the end of a long page.
    assert page.evaluate("window.scrollY") > 0
    assert page.locator("header").bounding_box()["y"] == 0


def test_empty_state_shown(page, live_server):
    _goto(page, live_server)
    expect(page.get_by_text("Keine anstehenden Events")).to_be_visible()


def test_tab_switching(page, live_server):
    _goto(page, live_server)
    # Default tab is the list
    expect(page.locator("#tab-list")).to_be_visible()
    # Switch to calendar
    page.get_by_role("button", name="Kalender").click()
    expect(page.locator("#tab-calendar")).to_be_visible()
    expect(page.locator("#tab-list")).to_be_hidden()
    # Switch back
    page.get_by_role("button", name="Liste", exact=True).click()
    expect(page.locator("#tab-list")).to_be_visible()
    expect(page.locator("#tab-calendar")).to_be_hidden()


def test_create_tour_via_api_appears_in_list(page, live_server):
    resp = page.request.post(
        f"{live_server}/api/events",
        data={
            "event_type": "tour",
            "artist": ["E2E Band"],
            "tour_name": "E2E Tour",
            "concerts": [{"date": FUTURE_DATE, "city": "Berlin", "venue": "Arena"}],
        },
    )
    assert resp.ok, f"API create failed: {resp.status}"
    _goto(page, live_server)
    expect(page.locator("#event-list").get_by_text("E2E Band").first).to_be_visible()
    expect(page.locator("#event-list").get_by_text("Berlin").first).to_be_visible()
    expect(page.locator("#event-list").get_by_text("E2E Tour").first).to_be_visible()


def test_create_festival_via_api_appears_in_list(page, live_server):
    page.request.post(
        f"{live_server}/api/events",
        data={
            "event_type": "festival",
            "name": "Test Festival",
            "city": "Köln",
            "venue": "Rheinpark",
            "date": FUTURE_DATE,
        },
    )
    _goto(page, live_server)
    expect(page.locator("#event-list").get_by_text("Test Festival").first).to_be_visible()
    expect(page.locator("#event-list").get_by_text("Köln").first).to_be_visible()


def test_open_new_event_modal(page, live_server):
    _goto(page, live_server)
    page.locator("header .btn-new").click()
    expect(page.locator("#event-modal.open")).to_be_visible()
    expect(page.get_by_text("Tour / Konzert")).to_be_visible()
    expect(page.locator("#opt-festival")).to_be_visible()


def test_create_tour_via_ui(page, live_server):
    """Full UI flow: open modal → fill tour form → save → verify in list."""
    _goto(page, live_server)
    page.locator("header .btn-new").click()
    expect(page.locator("#event-modal.open")).to_be_visible()

    # Artist is a pill input — type + Enter adds it as a tag
    page.locator("#artist-input").fill("UI Band")
    page.locator("#artist-input").press("Enter")
    page.locator("#f-tourname").fill("UI Tour")

    # Add a concert block and fill required fields
    page.get_by_role("button", name="Konzert hinzufügen").click()
    page.locator(".cb-date").fill(FUTURE_DATE)
    page.locator(".cb-city").fill("Hamburg")
    page.locator(".cb-venue").fill("Bar")

    # Save and wait for the modal to close (saveEvent removes .open on success)
    page.locator("#btn-save").click()
    expect(page.locator("#event-modal.open")).to_be_hidden()

    # The event should now appear in the list (datachange event triggers renderList)
    expect(page.locator("#event-list").get_by_text("UI Band").first).to_be_visible()
    expect(page.locator("#event-list").get_by_text("Hamburg").first).to_be_visible()


def _watch_vendor(page):
    """Collect the requests for bundled libraries and the uncaught page errors."""
    requests, errors = [], []

    def note(request):
        if "/static/vendor/" in request.url and "/fonts-" not in request.url:
            requests.append(request.url)

    page.on("request", note)
    page.on("pageerror", lambda e: errors.append(str(e)))
    return requests, errors


def test_libraries_load_with_their_tab(page, live_server):
    requests, errors = _watch_vendor(page)
    _goto(page, live_server)
    expect(page.get_by_text("Keine anstehenden Events")).to_be_visible()
    assert requests == []

    # Leave the calendar before Three.js has arrived, then come back.
    calendar = page.get_by_role("button", name="Kalender")
    calendar.click()
    page.get_by_role("button", name="Karte", exact=True).click()
    expect(page.locator("#map .leaflet-control-zoom")).to_be_visible()
    calendar.click()
    # Without WebGL there is a message instead of the road.
    expect(page.locator("#road-canvas canvas, #road-canvas .empty-state")).to_have_count(1)
    assert sum("three" in url for url in requests) == 1
    assert sum(url.endswith("leaflet.js") for url in requests) == 1
    assert errors == []


@pytest.fixture
def page_without_sw(browser):
    """Requests made by a service worker would bypass `page.route()`."""
    context = browser.new_context(service_workers="block")
    # As for `page`: the popup about new features would cover the page.
    context.route("**/api/kv/news", lambda route: route.fulfill(status=503, json={}))
    yield context.new_page()
    context.close()


def test_app_works_without_libraries(page_without_sw, live_server):
    page = page_without_sw
    _, errors = _watch_vendor(page)
    page.route("**/static/vendor/**", lambda route: route.abort())
    _goto(page, live_server)
    page.get_by_role("button", name="Kalender").click()
    expect(page.locator("#road-canvas")).to_contain_text("konnte nicht geladen werden")
    expect(page.locator("#cal-grid .cal-cell").first).to_be_visible()
    page.get_by_role("button", name="Karte", exact=True).click()
    expect(page.locator("#map")).to_contain_text("konnte nicht geladen werden")

    # Opening the tab again retries.
    page.unroute("**/static/vendor/**")
    page.get_by_role("button", name="Karte", exact=True).click()
    expect(page.locator("#map .leaflet-control-zoom")).to_be_visible()
    assert errors == []


def test_year_in_review(page, live_server):
    """Swipe through the last year and draw the picture with a real canvas."""
    year = date.today().year - 1
    concert = {"date": f"{year}-05-02", "city": "Köln", "venue": "Halle", "price": 40}
    tour = {"event_type": "tour", "artist": ["E2E Band"], "tour_name": "", "support": []}
    resp = page.request.post(
        f"{live_server}/api/events", data=tour | {"concerts": [concert | {"tags": ["tickets"]}]}
    )
    assert resp.ok
    page.context.unroute("**/api/kv/news")  # this test is about the popup, too
    _goto(page, live_server)
    # Once per account, as soon as there is something to look back on.
    expect(page.locator("#news-modal")).to_contain_text("Jahresrückblick")
    page.locator("#news-ok").click()
    page.get_by_role("button", name="Shows", exact=True).click()
    page.get_by_role("button", name=f"Dein Konzertjahr {year}").click()
    review = page.locator("dialog.recap")
    expect(review.locator(".recap-card.is-active")).to_contain_text(str(year))
    review.get_by_role("button", name="Weiter").click()
    expect(review.locator(".recap-card.is-active")).to_contain_text("1 Konzert")
    picture = review.locator(".recap-preview img")
    expect(picture).to_be_attached()
    assert picture.evaluate("i => i.decode().then(() => [i.naturalWidth, i.naturalHeight])") == [
        1080,
        1920,
    ]
    page.keyboard.press("Escape")
    expect(review).to_be_hidden()


def test_road_takes_new_colours_without_reload(page, live_server):
    """After a colour change the road looks exactly as after a reload."""
    page.request.post(
        f"{live_server}/api/events",
        data={"event_type": "festival", "name": "Farbfest", "date": FUTURE_DATE},
    )
    picture = "() => document.querySelector('#road-canvas canvas').toDataURL()"

    def open_road():
        page.goto(live_server)
        page.get_by_role("button", name="Kalender", exact=True).click()
        expect(page.locator("#road-canvas canvas")).to_have_count(1)
        page.evaluate("document.fonts.ready")
        page.wait_for_timeout(500)

    open_road()
    changes = [
        "applyTheme('light')",
        "applyTheme('midnight')",
        *(
            f"saveColors('{key}', '{value}')"
            for key, value in {
                "--surface2": "#204060",
                "--surface3": "#603020",
                "--accent": "#ff0000",
                "--text": "#00ff00",
                "--festival": "#8080ff",
            }.items()
        ),
        "resetPresetColors()",
    ]
    for change in changes:
        before = page.evaluate(picture)
        page.evaluate(f"() => {{ {change}; }}")
        page.wait_for_function(f"old => ({picture})() !== old", arg=before)
        page.wait_for_timeout(200)
        switched = page.evaluate(picture)
        open_road()
        assert page.evaluate(picture) == switched, change
