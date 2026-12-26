"""Selbst gemalte Plakate, Logos und Profilbilder für die erfundenen Demo-Daten.

Alles entsteht aus einfachen Formen als SVG. Es gibt keine Vorlagen, Fotos oder Logos
echter Bands.
"""

import math
import random
from html import escape

W, H = 600, 850


def _text(x, y, value, size, fill, *, width=None, anchor="start", spacing=0, rotate=0):
    """Eine Zeile in Bebas Neue, bei `width` auf diese Breite gezogen."""
    fit = f' textLength="{width}" lengthAdjust="spacingAndGlyphs"' if width else ""
    turn = f' transform="rotate({rotate} {x} {y})"' if rotate else ""
    return (
        f'<text x="{x}" y="{y}" font-size="{size}" fill="{fill}" text-anchor="{anchor}" '
        f'letter-spacing="{spacing}"{fit}{turn}>{escape(value)}</text>'
    )


# ── Motive ────────────────────────────────────────────────────────────────────


def current(a, b, c):
    """Hochspannung: ein Blitz vor Ringen."""
    rings = "".join(
        f'<circle cx="300" cy="360" r="{r}" fill="none" stroke="{b}" stroke-width="{w}"/>'
        for r, w in ((290, 3), (250, 6), (205, 10), (155, 16))
    )
    bolt = f'<path d="M350 60 165 400h110l-55 270 230-350H330z" fill="{c}"/>'
    return rings + bolt


def turbine(a, b, c):
    blades = "".join(
        f'<path d="M300 370C340 250 420 190 520 170 500 270 420 350 300 370z" '
        f'fill="{b if i % 2 else c}" transform="rotate({i * 40} 300 370)"/>'
        for i in range(9)
    )
    return blades + f'<circle cx="300" cy="370" r="46" fill="{a}"/>'


def teeth(a, b, c):
    upper = "".join(f'<path d="M{x} 0h120l-60 {h}z" fill="{b}"/>' for x, h in _jaw(330))
    lower = "".join(f'<path d="M{x} 700h120l-60-{h}z" fill="{c}"/>' for x, h in _jaw(270))
    return upper + lower


def _jaw(height):
    return [(i * 120, height - abs(i - 2) * 55) for i in range(5)]


def northern(a, b, c):
    bands = ""
    for i in range(9):
        x = 40 + i * 62
        h = 260 + 170 * math.sin(i * 1.1)
        bands += (
            f'<path d="M{x} {520 - h:.0f}q24 {h / 2:.0f} 0 {h:.0f}h38q24-{h / 2:.0f} 0-{h:.0f}z" '
            f'fill="{b if i % 2 else c}" opacity="{0.55 + 0.05 * i:.2f}"/>'
        )
    return bands + f'<path d="M0 520 130 430l90 70 120-130 110 120 70-50 80 80v180H0z" fill="{a}"/>'


def waves(a, b, c):
    rows = f'<circle cx="410" cy="230" r="130" fill="{c}"/>'
    for i in range(7):
        y = 300 + i * 58
        d = f"M-60 {y}" + "q60-60 120 0t120 0" * 3
        rows += f'<path d="{d}V900H-60z" fill="{b if i % 2 else a}"/>'
    return rows


def antlers(a, b, c):
    side = (
        '<path d="M300 610C290 470 190 430 150 320M205 408C130 400 95 350 85 270'
        'M172 362C190 290 180 220 140 160M240 455C260 380 250 310 225 250" '
        f'fill="none" stroke="{b}" stroke-width="26" stroke-linecap="round"/>'
    )
    return (
        f'<circle cx="300" cy="340" r="235" fill="{c}"/>{side}'
        f'<g transform="translate(600 0) scale(-1 1)">{side}</g>'
    )


def radio(a, b, c):
    rnd = random.Random(4)
    bars = ""
    for i in range(23):
        h = 60 + 430 * abs(math.sin(i * 0.42)) * (0.6 + 0.4 * rnd.random())
        color = c if i % 5 == 2 else b
        bars += (
            f'<rect x="{26 + i * 24}" y="{360 - h / 2:.0f}" width="13" height="{h:.0f}" '
            f'rx="6" fill="{color}"/>'
        )
    return bars


def moth(a, b, c):
    rays = "".join(
        f'<path d="M300 90 {x} 720h70z" fill="{b}" opacity=".28"/>' for x in range(-120, 660, 130)
    )
    wing = (
        f'<path d="M300 380C210 230 80 240 50 330c40 120 160 140 250 90z" fill="{c}"/>'
        f'<path d="M300 420c-80 20-140 90-120 170 70 10 120-70 120-130z" fill="{c}" opacity=".75"/>'
        f'<circle cx="140" cy="335" r="30" fill="{a}"/>'
    )
    return (
        f'{rays}<circle cx="300" cy="90" r="56" fill="{b}"/>{wing}'
        f'<g transform="translate(600 0) scale(-1 1)">{wing}</g>'
        f'<rect x="289" y="340" width="22" height="190" rx="11" fill="{b}"/>'
    )


def harbour(a, b, c):
    cranes = "".join(
        f'<g transform="translate({x} {y}) scale({s})"><path d="M0 0h16v330H0zM-120 40h330v14H-120z'
        f'M8-60 210 40H-120z" fill="{b}"/><path d="M180 54h5v120h-5zM160 174h46v40h-46z" '
        f'fill="{c}"/></g>'
        for x, y, s in ((150, 240, 1.05), (390, 330, 0.75), (520, 390, 0.5))
    )
    boxes = "".join(
        f'<rect x="{i * 86 - 10}" y="{560 - (i * 37 % 3) * 42}" width="80" height="200" '
        f'fill="{c if i % 3 == 0 else b}"/>'
        for i in range(8)
    )
    return cranes + boxes


def kiosk(a, b, c):
    return (
        f'<ellipse cx="300" cy="360" rx="285" ry="92" fill="none" stroke="{c}" stroke-width="20" '
        f'transform="rotate(-22 300 360)"/><circle cx="300" cy="360" r="165" fill="{b}"/>'
        f'<path d="M135 360a165 165 0 0 1 330 0z" fill="{c}" transform="rotate(-22 300 360)"/>'
        f'<circle cx="92" cy="180" r="22" fill="{b}"/><circle cx="510" cy="560" r="34" fill="{b}"/>'
    )


def stripes(a, b, c):
    sun = "".join(
        f'<rect x="60" y="{150 + i * 46}" width="480" height="{42 - i * 4}" fill="{b}"/>'
        for i in range(10)
    )
    return (
        f'<clipPath id="sun"><circle cx="300" cy="370" r="225"/></clipPath>'
        f'<g clip-path="url(#sun)">{sun}</g><path d="M0 590h600v14H0zM0 630h600v8H0z" fill="{c}"/>'
    )


def dyke(a, b, c):
    grass = "".join(
        f'<path d="M{x} 720q{8 if x % 40 else -14}-120 {16 if x % 60 else -26}-{170 + x * 7 % 90}'
        f'q-4 120 6 200z" fill="{a}"/>'
        for x in range(0, 620, 20)
    )
    return (
        f'<circle cx="300" cy="330" r="180" fill="{c}"/>'
        f'<path d="M0 470Q200 380 380 440T600 400V850H0z" fill="{b}"/>{grass}'
    )


def heap(a, b, c):
    layers = "".join(
        f'<path d="M{-60 + i * 36} 720 {240 + i * 10} {170 + i * 72}h{120 - i * 4}'
        f'L{660 - i * 30} 720z" fill="{b if i % 2 else c}"/>'
        for i in range(7)
    )
    beams = "".join(
        f'<path d="M300 180 {x} 0h60z" fill="{b}" opacity=".5"/>' for x in (20, 160, 300, 460)
    )
    return beams + layers


def forest(a, b, c):
    trees = ""
    for i, (x, h) in enumerate(((60, 380), (190, 520), (320, 430), (440, 570), (560, 400))):
        color = b if i % 2 else c
        for k in range(3):
            y = 700 - h + k * h / 4
            half = 50 + k * 26
            trees += (
                f'<path d="M{x} {y:.0f} {x + half} {y + h / 2.4:.0f}H{x - half}z" fill="{color}"/>'
            )
        trees += f'<rect x="{x - 8}" y="600" width="16" height="130" fill="{color}"/>'
    return f'<circle cx="430" cy="170" r="80" fill="{c}" opacity=".5"/>{trees}'


# ── Plakat, Logo, Vorschaubild, Profilbild ────────────────────────────────────


def poster(motif, colors, title, subtitle, foot):
    """`colors`: Grund, Fläche 1, Fläche 2, Schrift."""
    a, b, c, ink = colors
    lines = title if isinstance(title, list) else [title]
    size = 150 if len(lines) == 1 else 104
    top = 742 - (len(lines) - 1) * 92
    body = "".join(
        _text(36, top + i * 92, line, size, ink, width=528 if len(line) > 7 else None)
        for i, line in enumerate(lines)
    )
    band = f'<rect y="{top - size * 0.86:.0f}" width="600" height="400" fill="{a}"/>'
    return _svg(
        W,
        H,
        f'<rect width="600" height="850" fill="{a}"/>{motif(a, b, c)}{band}{body}'
        + _text(36, 786, subtitle, 34, ink, spacing=2)
        + _text(36, 822, foot, 24, b, spacing=3),
    )


def logo(lines, color, style=0):
    """Schriftzug auf durchsichtigem Grund, wie ein Bandlogo."""
    lines = lines if isinstance(lines, list) else [lines]
    height = 40 + 130 * len(lines)
    body = "".join(
        _text(20, 135 + i * 128, line, 150, color, width=560) for i, line in enumerate(lines)
    )
    if style == 1:
        body = f'<g transform="skewX(-12) translate(18 0) scale(.93 1)">{body}</g>'
    if style == 2:
        body += f'<rect x="20" y="{height - 22}" width="560" height="12" fill="{color}"/>'
    return _svg(W, height, body)


def thumb(motif, colors, title):
    a, b, c, ink = colors
    return _svg(
        480,
        360,
        f'<rect width="480" height="360" fill="{a}"/>'
        f'<g transform="translate(60 -75) scale(.6)">{motif(a, b, c)}</g>'
        # YouTube-Bilder sind 4:3, die App zeigt davon die mittleren 16:9.
        f'<rect y="244" width="480" height="116" fill="{a}"/>' + _text(24, 298, title, 54, ink),
    )


def avatar(back, skin, hair, shirt, style):
    """Ein Gesicht aus Grundformen, keine echte Person."""
    long_hair = f'<path d="M38 92a62 62 0 0 1 124 0v66H38z" fill="{hair}"/>'
    cut = {
        0: '<path d="M46 96c-6-70 114-78 110 2-30-6-46-20-58-36-10 20-28 32-52 34z" '
        f'fill="{hair}"/>',
        1: f'<path d="M44 92c0-74 112-74 112 0-26-22-82-26-112 0z" fill="{hair}"/>',
        2: f'<circle cx="100" cy="40" r="26" fill="{hair}"/>'
        f'<path d="M46 90c2-64 106-64 108 0-34-20-74-20-108 0z" fill="{hair}"/>',
    }[style % 3]
    return _svg(
        200,
        200,
        f'<rect width="200" height="200" fill="{back}"/>{long_hair if style > 2 else ""}'
        f'<path d="M18 200c4-52 40-66 82-66s78 14 82 66z" fill="{shirt}"/>'
        f'<rect x="84" y="118" width="32" height="34" rx="14" fill="{skin}"/>'
        f'<ellipse cx="100" cy="92" rx="44" ry="50" fill="{skin}"/>{cut}',
    )


def _svg(width, height, body):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" '
        f'height="{height}" font-family="\'Bebas Neue\'">{body}</svg>'
    )
