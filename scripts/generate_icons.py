"""Render all app icons (PNG, ICO) from the SVGs in `scripts/icons/`.

Run it after changing one of the SVGs: `uv run python scripts/generate_icons.py`
It needs Chromium (`uv run playwright install chromium`, or an existing one with
`--chromium <path>` or KP_CHROMIUM).

Installed apps only notice a new icon by its URL. After changing the drawing, also
raise `?v=` of the icons in `static/manifest.json`.
"""

import argparse
import io
import os
from pathlib import Path

from PIL import Image
from playwright.sync_api import Browser, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / "scripts" / "icons"

# Output → source and size in pixels.
PNGS = {
    "static/icon-32x32.png": ("icon-small", 32),
    "static/icon-180x180.png": ("icon-full", 180),  # iOS rounds the corners itself
    "static/icon-192x192.png": ("icon", 192),
    "static/icon-512x512.png": ("icon", 512),
    "static/icon-maskable-192x192.png": ("icon-maskable", 192),
    "static/icon-maskable-512x512.png": ("icon-maskable", 512),
    "static/badge-96x96.png": ("badge", 96),
    "homeassistant/icon.png": ("icon", 192),
    "homeassistant/logo.png": ("icon", 512),
}
FAVICON, FAVICON_SOURCE, FAVICON_SIZES = "static/favicon.ico", "icon-small", (16, 32, 48)


def render(browser: Browser, source: str, size: int) -> Image.Image:
    svg = (SOURCES / f"{source}.svg").read_text("utf-8")
    page = browser.new_page(viewport={"width": size, "height": size}, device_scale_factor=1)
    page.set_content(
        "<!doctype html><style>body{margin:0}svg{display:block;width:100vw;height:100vh}</style>"
        + svg
    )
    image = Image.open(io.BytesIO(page.screenshot(omit_background=True))).convert("RGBA")
    page.close()
    # Without transparency (iOS would show it black) the alpha channel is dropped.
    return image.convert("RGB") if image.getextrema()[3][0] == 255 else image


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--chromium",
        default=os.environ.get("KP_CHROMIUM") or None,
        help="path of the Chromium executable (default: the one installed by Playwright)",
    )
    args = parser.parse_args()

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=args.chromium)
        for name, (source, size) in PNGS.items():
            render(browser, source, size).save(ROOT / name, optimize=True)
        # Every size is drawn on its own instead of being scaled down.
        *small, largest = (render(browser, FAVICON_SOURCE, size) for size in FAVICON_SIZES)
        largest.save(
            ROOT / FAVICON, sizes=[(size, size) for size in FAVICON_SIZES], append_images=small
        )
        browser.close()

    for name in (*PNGS, FAVICON):
        print(f"{(ROOT / name).stat().st_size:>7}  {name}")


if __name__ == "__main__":
    main()
