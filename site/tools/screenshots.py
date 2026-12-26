"""Erneuert die Bilder der Projektseite: Demo-Daten anlegen, App starten, fotografieren.

    uv run python site/tools/screenshots.py              alle Bilder nach site/img/
    uv run python site/tools/screenshots.py --only road  nur Bilder, deren Name so beginnt
    uv run python site/tools/screenshots.py --serve      nur den Demo-Server starten

Braucht Chromium (`uv run playwright install chromium`, sonst `--chromium PFAD`). Die
Demo-Daten liegen in einem neuen Ordner im Temp-Verzeichnis und werden danach gelöscht.
Echte Daten in data/ werden nicht angefasst.
"""

import argparse
import tempfile
import threading
from datetime import datetime
from io import BytesIO
from pathlib import Path
from zoneinfo import ZoneInfo

import demo_data
from PIL import Image
from playwright.sync_api import Browser, Page, sync_playwright

SITE = Path(__file__).resolve().parents[1]
FONTS = SITE / "fonts"
DESKTOP, TALL, NARROW, PHONE = (1280, 800), (1280, 1700), (900, 1100), (390, 844)

# Wie die Google-Schriften der App, nur ohne Netz.
FONT_CSS = """
@font-face { font-family: 'Bebas Neue'; src: url(/demo-font/bebas-neue.woff2); }
@font-face { font-family: 'DM Sans'; font-weight: 100 1000; src: url(/demo-font/dm-sans.woff2); }
"""


class Camera:
    """Fotografiert die App, angemeldet als Lena."""

    def __init__(self, browser: Browser, url: str, demo: dict, out: Path, only: str):
        self.browser, self.url, self.demo, self.out, self.only = browser, url, demo, out, only
        context = browser.new_context()
        login = {"username": "admin", "password": demo_data.PASSWORD}
        context.request.post(f"{url}/login", form=login)
        self.cookies = context.cookies()
        context.close()

    def page(self, size: tuple[int, int], theme: str) -> Page:
        context = self.browser.new_context(
            viewport={"width": size[0], "height": size[1]},
            device_scale_factor=2,
            locale="de-DE",
            timezone_id="Europe/Berlin",
            has_touch=size == PHONE,
            is_mobile=size == PHONE,
            reduced_motion="reduce",
            service_workers="block",
        )
        context.add_cookies(self.cookies)
        context.add_init_script(f"localStorage.setItem('kp-theme', '{theme}')")
        context.route("**/*", self._route)
        page = context.new_page()
        page.goto(self.url)
        page.locator("#event-list .event-card, #event-list article").first.wait_for()
        page.evaluate("document.fonts.ready")
        page.wait_for_timeout(500)
        return page

    def _route(self, route):
        """Nur der Demo-Server antwortet; Schriften und Vorschaubilder kommen von hier."""
        url = route.request.url
        if "/demo-font/" in url:
            route.fulfill(path=FONTS / url.rsplit("/", 1)[1])
        elif "fonts.googleapis.com" in url:
            css = FONT_CSS.replace("/demo-font", f"{self.url}/demo-font")
            route.fulfill(body=css, content_type="text/css")
        elif "/api/song-thumb/" in url:
            image = self.demo["thumbs"].get(url.rsplit("/", 1)[1])
            route.fulfill(body=image, content_type="image/png") if image else route.abort()
        elif url.startswith(self.url):
            route.continue_()
        else:
            route.abort()

    def wants(self, name: str) -> bool:
        return name.startswith(self.only)

    def take(self, name: str, size: tuple[int, int], view, width: int, theme: str):
        page = self.page(size, theme)
        clip = view(page, self.demo) if view else None
        page.wait_for_timeout(500)
        # Am Handy gehört immer der ganze Bildschirm ins Bild.
        self.save(page, name, width, None if size == PHONE else clip)
        page.context.close()

    def save(self, page: Page, name: str, width: int, clip=None, quality=80):
        """Als WebP mit `width` Bildpunkten Breite speichern."""
        png = page.screenshot(clip=clip, animations="disabled")
        image = Image.open(BytesIO(png)).convert("RGB")
        if image.width > width:
            height = round(image.height * width / image.width)
            image = image.resize((width, height), Image.Resampling.LANCZOS)
        path = self.out / f"{name}.webp"
        image.save(path, quality=quality, method=6)
        print(f"{path.name:28} {image.width}x{image.height} {path.stat().st_size // 1024} kB")


def tab(page: Page, label: str):
    page.locator(f".tab[aria-label='{label}']").click()
    page.mouse.move(0, 0)  # sonst steht der Tooltip im Bild
    page.wait_for_timeout(700)


def around(page: Page, *selectors: str, margin=0, height=None) -> dict:
    """Ausschnitt um alle genannten Elemente."""
    boxes = [page.locator(s).first.bounding_box() for s in selectors]
    left = min(b["x"] for b in boxes) - margin
    top = min(b["y"] for b in boxes) - margin
    right = max(b["x"] + b["width"] for b in boxes) + margin
    bottom = max(b["y"] + b["height"] for b in boxes) + margin
    return {"x": left, "y": top, "width": right - left, "height": height or bottom - top}


# ── Ansichten: stellen die App ein und liefern bei Bedarf einen Ausschnitt ────


def calendar(page: Page, _demo):
    tab(page, "Kalender")
    page.locator("#road-canvas canvas").wait_for()
    page.locator(".cal-header .cal-nav").last.click()
    page.wait_for_timeout(500)
    return around(page, ".calendar-panel", margin=8)


def road(page: Page, demo):
    """Die Straße im Sommer, kurz vor zwei Festivals."""
    tab(page, "Kalender")
    page.locator("#road-canvas canvas").wait_for()
    page.locator(".cal-header .cal-nav").last.click()  # am Handy steht der Monat mit im Bild
    today, target = demo["calendar"].today.isoformat(), demo["calendar"].summer(6, 2)[0]
    days = page.evaluate("state.allEvents.flatMap(e => e.concerts || [e]).map(c => c.date)")
    # „»“ hält einmal je Tag, an dem etwas ist.
    for _ in {day for day in days if today < day <= target}:
        page.locator(".road-header .timeline-btn").last.click()
    page.wait_for_timeout(2500)
    page.locator("#road-panel").scroll_into_view_if_needed()
    page.wait_for_timeout(500)
    return around(page, "#road-panel", margin=0)


def shows(page: Page, _demo):
    tab(page, "Shows")


def songs(page: Page, _demo):
    tab(page, "Freunde")
    return around(page, "#song-stories", "#friends-songs", margin=16, height=850)


def feed(page: Page, _demo):
    tab(page, "Freunde")
    to_top = "e => scrollTo(0, e.getBoundingClientRect().top + scrollY - 80)"
    page.locator("#friends-feed").evaluate(to_top)
    return around(page, "#friends-feed", margin=16)


def setlists(page: Page, demo):
    page.evaluate("id => openDetail(id)", demo["tour"])
    button = page.locator("#detail-panel").get_by_text("Setlists").first
    button.click()
    page.wait_for_timeout(1500)
    button.evaluate("e => e.scrollIntoView({ block: 'start' })")
    page.wait_for_timeout(500)
    return around(page, ".setlist-act >> nth=0", ".setlist-act >> nth=1", margin=14)


def news(page: Page, _demo):
    page.locator("#notif-btn").click()
    page.mouse.move(0, 0)
    page.wait_for_timeout(600)
    panel = around(page, "#notif-panel")
    # Die Freundschaftsanfragen darunter sagen nichts Neues.
    end = page.locator(".notif-item").filter(has_text="befreundet").first.bounding_box()["y"]
    return panel | {"height": end - panel["y"]}


def midnight(page: Page, _demo):
    page.evaluate("applyTheme('midnight')")


# Name, Fenster, Ansicht, Breite des Bilds
SHOTS = (
    ("list", DESKTOP, None, 2000),
    ("calendar", NARROW, calendar, 1200),
    ("road", NARROW, road, 1720),
    ("shows", DESKTOP, shows, 1800),
    ("songs", TALL, songs, 1800),
    ("feed", TALL, feed, 1800),
    ("setlists", DESKTOP, setlists, 1360),
    ("news", DESKTOP, news, 700),
    ("phone-list", PHONE, None, 780),
    ("phone-road", PHONE, road, 780),
    ("phone-shows", PHONE, shows, 780),
    ("phone-songs", PHONE, songs, 780),
    ("phone-feed", PHONE, feed, 780),
    ("phone-setlists", PHONE, setlists, 780),
)


def shoot(camera: Camera):
    for name, size, view, width in SHOTS:
        for theme in ("dark", "light"):
            if camera.wants(name):
                camera.take(f"{name}-{theme}", size, view, width, theme)
    if camera.wants("list-midnight"):
        camera.take("list-midnight", DESKTOP, midnight, 2000, "dark")
    if camera.wants("phone-list-midnight"):
        camera.take("phone-list-midnight", PHONE, midnight, 780, "dark")


def sharing_image(browser: Browser, out: Path):
    """Das Vorschaubild für geteilte Links: Logo und Konzertliste."""
    logo = (demo_data.REPO / "scripts/icons/icon-full.svg").read_text(encoding="utf-8")
    page = browser.new_page(viewport={"width": 1200, "height": 630})
    with tempfile.TemporaryDirectory(prefix="konzertplaner-art-") as folder:
        file = Path(folder) / "og.html"
        file.write_text(
            f"""<style>
            @font-face {{ font-family: Bebas; src: url({(FONTS / "bebas-neue.woff2").as_uri()}) }}
            body {{ margin: 0; height: 630px; overflow: hidden; background: #e8ff47 }}
            svg {{ position: absolute; left: 34px; top: 40px; width: 300px; border-radius: 48px }}
            p {{ position: absolute; left: 40px; top: 372px; margin: 0; color: #121212;
                 font: 78px/.94 Bebas; letter-spacing: 1px }}
            img {{ position: absolute; left: 400px; top: 60px; width: 1000px; border-radius: 18px }}
            </style>{logo}<p>Alle deine<br>Konzerte<br>an einem Ort</p>
            <img src="{(out / "list-dark.webp").resolve().as_uri()}">""",
            encoding="utf-8",
        )
        page.goto(file.as_uri())
        page.evaluate("document.fonts.ready")
        png = page.screenshot()
    Image.open(BytesIO(png)).convert("RGB").save(out / "og.jpg", quality=86, optimize=True)
    page.close()


def main():
    parser = argparse.ArgumentParser(description="Bilder der Projektseite erneuern")
    parser.add_argument("--out", type=Path, default=SITE / "img", help="Zielordner")
    parser.add_argument("--only", default="", help="nur Bilder, deren Name so beginnt")
    parser.add_argument("--chromium", help="Pfad zu Chromium statt dem von Playwright")
    parser.add_argument("--serve", action="store_true", help="nur den Demo-Server starten")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="konzertplaner-demo-") as folder:
        server, app = demo_data.start_server(Path(folder))
        url = f"http://localhost:{server.server_port}"
        with sync_playwright() as p:
            options = [
                "--use-angle=swiftshader",  # 3D ohne Grafikkarte
                "--enable-unsafe-swiftshader",
                "--proxy-server=direct://",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
            ]
            browser = p.chromium.launch(executable_path=args.chromium, args=options)
            demo = demo_data.seed(
                app, Painter(browser), datetime.now(ZoneInfo("Europe/Berlin")).date()
            )
            if args.serve:
                print(f"{url}  Konto: admin, Passwort: {demo_data.PASSWORD}  (Strg+C beendet)")
                threading.Event().wait()
            shoot(Camera(browser, url, demo, args.out, args.only))
            if (args.out / "list-dark.webp").exists():
                sharing_image(browser, args.out)
            browser.close()
        server.shutdown()


class Painter:
    """Macht aus einem SVG der Demo ein PNG, mit den Schriften der Seite."""

    def __init__(self, browser: Browser):
        self.page = browser.new_page()
        font = (FONTS / "bebas-neue.woff2").as_uri()
        self.folder = tempfile.TemporaryDirectory(prefix="konzertplaner-art-")
        self.file = Path(self.folder.name) / "art.html"
        self.head = (
            f"<style>@font-face{{font-family:'Bebas Neue';src:url({font})}}"
            "body{margin:0;background:transparent}svg{display:block}</style>"
        )

    def __call__(self, svg: str) -> bytes:
        self.file.write_text(self.head + svg, encoding="utf-8")
        self.page.goto(self.file.as_uri())
        self.page.evaluate("document.fonts.ready")
        return self.page.locator("svg").screenshot(omit_background=True)


if __name__ == "__main__":
    main()
