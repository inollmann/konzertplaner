"""Demo-Server mit erfundenen Daten für die Bilder der Projektseite.

Arbeitet nur mit einer eigenen Datenbank in einem neuen, leeren Ordner. Alles, was
die Oberfläche auch kann, läuft über die API. Direkt in die Datenbank kommen nur
Antworten fremder Dienste, die hier nicht gefragt werden sollen: Setlists und neue
Eventim-Termine.
"""

import io
import os
import sys
import threading
import uuid
from datetime import date, timedelta
from pathlib import Path

import demo_art as art

REPO = Path(__file__).resolve().parents[2]
PASSWORD = "nur-fuer-die-demo"

# Grund, Fläche 1, Fläche 2, Schrift
LOOKS = {
    "Nachtpfand": (art.current, ("#1b1035", "#6f3cff", "#ffd84a", "#fff3d6")),
    "Velvet Turbine": (art.turbine, ("#3a0f1c", "#e4572e", "#f6b26b", "#ffe9cf")),
    "Hyänenherz": (art.teeth, ("#f2e9dc", "#d7263d", "#1b1b1e", "#1b1b1e")),
    "Amt für Nordlicht": (art.northern, ("#081c2b", "#2fd3a2", "#4a8fe7", "#e6fff6")),
    "Salzwasserkinder": (art.waves, ("#0f4c5c", "#5fc9c4", "#ffb563", "#fdf6e3")),
    "Paper Antlers": (art.antlers, ("#efe6d5", "#2b3a30", "#d98e5f", "#2b3a30")),
    "Radio Ostdamm": (art.radio, ("#101418", "#d9dfe5", "#ff4d3d", "#ffffff")),
    "Motte im Licht": (art.moth, ("#20232b", "#ffe08a", "#8c7ae6", "#ffe08a")),
    "The Tin Harbours": (art.harbour, ("#f4c542", "#1f2a44", "#d1495b", "#1f2a44")),
    "Orbit Kiosk": (art.kiosk, ("#ff7a59", "#fff0dc", "#2d1e4a", "#2d1e4a")),
    "Lumen Quay": (art.stripes, ("#241b4b", "#ff8fa3", "#ffd166", "#ffe3ea")),
    "Glimmerwerk": (art.stripes, ("#0c1b1a", "#c8f560", "#3f8f6d", "#eaffc4")),
    "Kaltstart Süd": (art.radio, ("#e9edf0", "#3b4a59", "#1273de", "#16202b")),
    "Sirup & Strom": (art.kiosk, ("#4d1238", "#ff9fce", "#ffd23f", "#ffe3f1")),
    "Fuchsbau Nord": (art.forest, ("#f0ddc0", "#b5451f", "#3b2a20", "#3b2a20")),
    "Deichrauschen": (art.dyke, ("#12355b", "#2f7f6f", "#ffcf56", "#fdf4dc")),
    "Halde Zwo": (art.heap, ("#1a1a1d", "#ff6b35", "#6b4e71", "#ffe5d4")),
    "Waldkante Open Air": (art.forest, ("#0e2a22", "#3fa76b", "#c6e377", "#f0ffd9")),
}

FRIENDS = [
    # Anmeldename, Vorname, Hintergrund, Haut, Haare, Kleidung, Frisur
    ("mira", "Mira", "#ffb563", "#f1c7a3", "#5a2e1f", "#0f4c5c", 4),
    ("emre", "Emre", "#5fc9c4", "#d9a27a", "#1e1a1a", "#d7263d", 1),
    ("tabea", "Tabea", "#c9b6ff", "#f6d5bd", "#c4552d", "#2b3a30", 5),
    ("jonte", "Jonte", "#f4c542", "#8d5a3c", "#17110f", "#6f3cff", 0),
]


class Calendar:
    """Termine relativ zu heute, damit die Bilder nie veraltet aussehen."""

    def __init__(self, today: date):
        self.today = today

    def month(self, offset: int, weekday: int, nth: int) -> str:
        """Der n-te Wochentag (0 = Montag) des Monats in `offset` Monaten."""
        index = self.today.year * 12 + self.today.month - 1 + offset
        first = date(index // 12, index % 12 + 1, 1)
        return (first + timedelta((weekday - first.weekday()) % 7 + 7 * (nth - 1))).isoformat()

    def summer(self, month: int, nth: int, years: int = 0) -> tuple[str, str]:
        """Freitag bis Sonntag in einem Sommer; 0 = der nächste, -1 = der davor."""
        year = self.today.year + (self.today.month >= 6) + years
        first = date(year, month, 1)
        friday = first + timedelta((4 - first.weekday()) % 7 + 7 * (nth - 1))
        return friday.isoformat(), (friday + timedelta(2)).isoformat()


def start_server(folder: Path):
    """Startet die App aus diesem Repository mit einer neuen Datenbank in `folder`."""
    folder = folder.resolve()
    if any(folder.iterdir()):
        sys.exit(f"{folder} ist nicht leer. Die Demo-Daten kommen nur in einen neuen Ordner.")
    database = folder / "demo.db"
    for name in ("SETLISTFM_API_KEY", "YOUTUBE_API_KEY"):
        os.environ.pop(name, None)
    os.environ |= {
        "DATABASE_URL": f"sqlite:///{database}",
        "KP_PASSWORD": PASSWORD,
        "KP_TESTING": "1",  # keine Übernahme aus data/, keine Hintergrunddienste
        "SETLISTFM_API_KEY": "demo",  # blendet die Setlists ein, gefragt wird niemand
        # Der Demo-Server soll keinen fremden Dienst erreichen.
        "HTTP_PROXY": "http://127.0.0.1:9",
        "HTTPS_PROXY": "http://127.0.0.1:9",
        "NO_PROXY": "",
    }
    sys.path.insert(0, str(REPO))
    import db

    if db.engine.url.database != str(database):
        sys.exit("Die App benutzt eine andere Datenbank als die der Demo. Abbruch.")
    from sqlmodel import select
    from werkzeug.serving import make_server

    import main
    from models import EventRow

    with db.session() as s:
        if len(db.list_users()) > 1 or s.exec(select(EventRow).limit(1)).first():
            sys.exit("Die Datenbank ist nicht neu. Abbruch.")
    server = make_server("127.0.0.1", 0, main.app, threaded=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, main.app


class Account:
    """Ein angemeldetes Konto, das die API benutzt wie die Oberfläche."""

    def __init__(self, app, username: str, password: str = PASSWORD):
        self.http = app.test_client()
        self._check(self.http.post("/login", data={"username": username, "password": password}))
        self.id = self.get("/api/auth/status")["user"]["id"]

    @staticmethod
    def _check(response):
        if response.status_code >= 400:
            sys.exit(f"{response.request.path}: {response.status_code} {response.text}")
        return response.get_json(silent=True)

    def get(self, url):
        return self._check(self.http.get(url))

    def send(self, method, url, data=None):
        return self._check(self.http.open(url, method=method, json=data or {}))

    def upload(self, url, field, image: bytes, **extra):
        data = {field: (io.BytesIO(image), "demo.png"), **extra}
        return self._check(self.http.post(url, data=data))


def seed(app, render, today: date) -> dict:
    """Füllt die Datenbank. `render(svg)` liefert ein PNG."""
    cal = Calendar(today)
    lena = Account(app, "admin")
    lena.send("PUT", "/api/account", {"first_name": "Lena", "last_name": "Demo"})
    lena.upload(
        "/api/account/avatar",
        "avatar",
        render(art.avatar("#e8ff47", "#eec1a0", "#2a211f", "#19485a", 2)),
    )
    friends = {}
    for username, first_name, *look in FRIENDS:
        invite = lena.send("POST", "/api/invites")["url"]
        joined = app.test_client().post(
            invite,
            data={
                "first_name": first_name,
                "last_name": "Demo",
                "username": username,
                "password": PASSWORD,
                "password2": PASSWORD,
            },
        )
        if joined.status_code != 303:
            sys.exit(f"Konto {username} wurde nicht angelegt.")
        friend = friends[username] = Account(app, username)
        friend.upload("/api/account/avatar", "avatar", render(art.avatar(*look)))
        friend.send("POST", "/api/friends/requests", {"user_id": lena.id})
        lena.send("POST", f"/api/friends/{friend.id}/accept")

    def poster(account, name, subtitle, foot):
        motif, colors = LOOKS[name]
        words = name.upper().replace(" OPEN AIR", "|OPEN AIR").replace("AMT FÜR ", "AMT FÜR|")
        words = words.replace("THE TIN ", "THE TIN|").replace("VELVET ", "VELVET|")
        words = words.replace("MOTTE IM ", "MOTTE IM|")
        image = render(art.poster(motif, colors, words.split("|"), subtitle, foot))
        return account.upload("/api/upload-poster", "poster", image)["id"]

    def tour(account, artist, tour_name, support, concerts, with_poster=True, **more):
        names = artist if isinstance(artist, list) else [artist]
        foot = " · ".join(dict.fromkeys(c[1].upper() for c in concerts))[:44]
        data = {
            "event_type": "tour",
            "artist": names,
            "tour_name": tour_name,
            "support": support,
            "poster": poster(account, names[0], tour_name.upper(), foot) if with_poster else None,
            "concerts": [
                {
                    "date": day,
                    "city": city,
                    "venue": venue,
                    "time": time,
                    "price": price,
                    "tags": tags,
                }
                for day, city, venue, time, price, tags in concerts
            ],
        }
        return account.send("POST", "/api/events", data | more)

    def festival(account, name, city, days, bands, price, tags, **more):
        foot = f"{city.upper()} · {len(bands)} BANDS"
        data = {
            "event_type": "festival",
            "name": name,
            "city": city,
            "venue": more.pop("venue"),
            "date": days[0],
            "end_date": days[1],
            "time": "14:00",
            "price": price,
            "tags": tags,
            "bands_to_watch": bands,
            "poster": poster(account, name, f"OPEN AIR {days[0][:4]}", foot),
        }
        return account.send("POST", "/api/events", data | more)

    ticket, watch = ["tickets"], ["watchlist"]
    mira, emre, tabea, jonte = friends.values()

    # ── Was ansteht ──
    main_tour = tour(
        lena,
        "Nachtpfand",
        "Unter Strom Tour",
        ["Orbit Kiosk", "Fuchsbau Nord"],
        [
            (cal.month(1, 4, 2), "Hamburg", "Halle am Fleet", "19:30", 42.5, ticket),
            (cal.month(1, 5, 2), "Berlin", "Gleiswerk 9", "19:30", 44, []),
            (cal.month(1, 1, 3), "Leipzig", "Kuppelsaal West", "20:00", 39.9, []),
            (cal.month(1, 3, 3), "Köln", "Zeche Rheinblick", "19:30", 42.5, watch),
        ],
        comment="Treffpunkt 18 Uhr am Seiteneingang.",
    )
    lena.send("POST", f"/api/events/{main_tour['id']}/members", {"user_ids": [mira.id]})
    concert = main_tour["concerts"][0]["id"]
    mira.send("PUT", f"/api/events/{main_tour['id']}/tags", {"concert_id": concert, "tags": ticket})

    tour(
        lena,
        "Salzwasserkinder",
        "Ebbe & Wut",
        ["Sirup & Strom"],
        [(cal.month(1, 2, 1), "Hamburg", "Klub Nachtfalter", "20:00", 24, ticket)],
    )
    tour(
        lena,
        ["Velvet Turbine", "The Tin Harbours"],
        "Slow Machines Tour",
        [],
        [
            (cal.month(2, 5, 1), "Hamburg", "Kesselsaal", "19:00", 51, watch),
            (cal.month(2, 6, 1), "Berlin", "Gleiswerk 9", "19:00", 51, []),
        ],
    )
    tour(
        lena,
        "Hyänenherz",
        "Zähne zeigen",
        ["Kaltstart Süd"],
        [
            (cal.month(1, 5, 4), "Bremen", "Speicher Elf", "20:00", 33, ticket),
            (cal.month(2, 4, 2), "Köln", "Zeche Rheinblick", "20:00", 33, []),
        ],
    )
    tour(
        lena,
        "Amt für Nordlicht",
        "Formular 7b",
        ["Glimmerwerk"],
        [
            (cal.month(3, 4, 1), "Hannover", "Kuppelsaal West", "20:00", 36, ticket),
        ],
    )
    for artist, tour_name, when, city, venue, price, tags in (
        ("Motte im Licht", "Sommerabende", cal.summer(6, 2), "Bremen", "Speicher Elf", 36, ticket),
        ("Paper Antlers", "Soft Weather", cal.summer(6, 4), "Hamburg", "Parkbühne Ost", 38, watch),
        ("Lumen Quay", "Open Air", cal.summer(7, 2), "Berlin", "Freilichtbühne Süd", 42, []),
    ):
        tour(lena, artist, tour_name, [], [(when[0], city, venue, "19:00", price, tags)])
    festival(
        lena,
        "Halde Zwo",
        "Essen",
        cal.summer(6, 3),
        ["Hyänenherz", "Radio Ostdamm", "Kaltstart Süd", "Orbit Kiosk", "Motte im Licht"],
        119,
        watch,
        venue="Halde Zwo",
    )
    beach = festival(
        lena,
        "Deichrauschen",
        "Büsum",
        cal.summer(8, 1),
        ["Nachtpfand", "Salzwasserkinder", "Lumen Quay", "Paper Antlers", "Sirup & Strom"],
        139,
        ticket,
        venue="Deichvorland",
    )
    lena.send(
        "POST", f"/api/events/{beach['id']}/members", {"user_ids": [mira.id, emre.id, tabea.id]}
    )
    for friend, tags in ((mira, ticket), (emre, ticket), (tabea, watch)):
        friend.send("PUT", f"/api/events/{beach['id']}/tags", {"concert_id": "", "tags": tags})

    # ── Was war ──
    ratings = {}

    def rate(event, **marks):
        names = event.get("bands_to_watch") or event["artist"] + event["support"]
        by_key = {name.split()[0].lower().replace("ä", "ae"): name for name in names}
        ratings[event["id"]] = {by_key[key]: mark for key, mark in marks.items()}
        return event

    def past(artist, tour_name, support, when, city, venue, price):
        return tour(lena, artist, tour_name, support, [(when, city, venue, "20:00", price, ticket)])

    rate(
        past(
            "Radio Ostdamm", "Sendeschluss Tour", ["Motte im Licht"], cal.month(-1, 4, 2),
            "Hamburg", "Kesselsaal", 38,
        ),
        radio=9,
        motte=8,
    )  # fmt: skip
    rate(
        past(
            "Lumen Quay", "Afterglow", ["Paper Antlers"], cal.month(-2, 5, 3),
            "Berlin", "Gleiswerk 9", 45,
        ),
        lumen=10,
        paper=8,
    )  # fmt: skip
    rate(
        past(
            "Orbit Kiosk", "Spätverkauf", ["Fuchsbau Nord"], cal.month(-3, 3, 2),
            "Hamburg", "Klub Nachtfalter", 21,
        ),
        orbit=7,
        fuchsbau=5,
    )  # fmt: skip
    rate(
        past(
            "Paper Antlers", "Soft Weather", [], cal.month(-9, 5, 1), "Köln",
            "Zeche Rheinblick", 34,
        ),
        paper=9,
    )  # fmt: skip
    rate(
        past(
            "Hyänenherz", "Erster Biss", ["Glimmerwerk"], cal.month(-14, 4, 2), "Bremen",
            "Speicher Elf", 29,
        ),
        hyaenenherz=8,
        glimmerwerk=6,
    )  # fmt: skip
    rate(
        past(
            "Glimmerwerk", "Kleine Lampen", [], cal.month(-26, 3, 3), "Hamburg",
            "Klub Nachtfalter", 19,
        ),
        glimmerwerk=7,
    )  # fmt: skip
    rate(
        festival(
            lena, "Deichrauschen", "Büsum", cal.summer(8, 1, -1),
            ["Nachtpfand", "Radio Ostdamm", "Velvet Turbine", "Amt für Nordlicht"], 129, ticket,
            venue="Deichvorland",
        ),
        nachtpfand=10,
        radio=8,
        velvet=9,
        amt=8,
    )  # fmt: skip
    rate(
        festival(
            lena, "Waldkante Open Air", "Göttingen", cal.summer(7, 2, -2),
            ["Kaltstart Süd", "Salzwasserkinder", "The Tin Harbours"], 79, ticket,
            venue="Waldkante",
        ),
        kaltstart=4,
        salzwasserkinder=9,
        the=7,
    )  # fmt: skip
    lena.send("PATCH", "/api/kv/ratings", ratings)

    # ── Wo Freunde auch waren, jeweils mit eigenem Event ──
    for friend, artist, tour_name, when, city, venue in (
        (mira, "Radio Ostdamm", "Sendeschluss Tour", cal.month(-1, 4, 2), "Hamburg", "Kesselsaal"),
        (mira, "Lumen Quay", "Afterglow", cal.month(-2, 5, 3), "Berlin", "Gleiswerk 9"),
        (emre, "Lumen Quay", "Afterglow", cal.month(-2, 5, 3), "Berlin", "Gleiswerk 9"),
        (mira, "Hyänenherz", "Erster Biss", cal.month(-14, 4, 2), "Bremen", "Speicher Elf"),
    ):
        tour(friend, artist, tour_name, [], [(when, city, venue, "20:00", 30, ticket)])

    # ── Was nur die Freunde vorhaben ──
    tour(
        mira,
        "Motte im Licht",
        "Fensterbank Tour",
        ["Lumen Quay"],
        [
            (cal.month(1, 4, 3), "Bremen", "Speicher Elf", "20:00", 27, ticket),
            (cal.month(2, 5, 2), "Leipzig", "Kuppelsaal West", "20:00", 27, []),
        ],
    )
    lamps = tour(
        emre,
        "Glimmerwerk",
        "Große Lampen",
        ["Kaltstart Süd"],
        [(cal.month(1, 5, 3), "Berlin", "Gleiswerk 9", "20:00", 26, ticket)],
    )
    tour(
        tabea,
        "Paper Antlers",
        "Harte Wetter",
        [],
        [(cal.month(2, 4, 3), "Köln", "Zeche Rheinblick", "20:00", 35, watch)],
    )
    festival(
        jonte,
        "Waldkante Open Air",
        "Göttingen",
        cal.summer(7, 2),
        ["Fuchsbau Nord", "Paper Antlers", "The Tin Harbours", "Glimmerwerk"],
        89,
        ticket,
        venue="Waldkante",
    )

    data = {"user_id": lena.id, "concert_id": lamps["concerts"][0]["id"]}
    data["message"] = "Hab eins übrig, kommst du mit?"
    emre.send("POST", f"/api/events/{lamps['id']}/ticket-requests", data)

    # ── Song des Monats ──
    current = f"{today:%Y-%m}"
    following = cal.month(1, 0, 1)[:7]
    thumbs = {}
    songs = (
        (lena, "Lumen Quay", "Harbour Lights Off", "Ab der dritten Minute laut machen."),
        (mira, "Motte im Licht", "Fensterbank", "Den Refrain wirst du nicht mehr los."),
        (emre, "Kaltstart Süd", "Choke gezogen", "Zwei Minuten, kein Gramm Fett."),
        (tabea, "Paper Antlers", "Rain Check", "Für den Heimweg nach dem Konzert."),
        (jonte, "Fuchsbau Nord", "Unterm Asphalt", "Kennt noch keiner, wird aber was."),
    )
    songs += ((lena, "Sirup & Strom", "Zuckerschock", "Tanzbefehl."),)  # für den nächsten Monat
    for i, (account, artist, title, comment) in enumerate(songs):
        video = f"demo-{uuid.uuid4().hex[:6]}"
        motif, colors = LOOKS[artist]
        thumbs[video] = render(art.thumb(motif, colors, title.upper()))
        song = {"artist": artist, "title": title, "comment": comment, "video_id": video}
        month = following if i == len(songs) - 1 else current
        account.send("PUT", f"/api/songs/{month}", song)
    lena.send("PUT", f"/api/songs/{current}/heard", {"user_id": tabea.id})

    # ── Favoriten mit Logo ──
    known = {a["name"]: a for a in lena.get("/api/artists")}
    favourites = (
        ("Nachtpfand", "NACHTPFAND", 1),
        ("Hyänenherz", "HYÄNENHERZ", 2),
        ("Lumen Quay", ["LUMEN", "QUAY"], 0),
        ("Salzwasserkinder", ["SALZWASSER", "KINDER"], 0),
        ("Radio Ostdamm", "RADIO OSTDAMM", 2),
        ("Motte im Licht", ["MOTTE", "IM LICHT"], 1),
    )
    ids = {}
    for name, lines, style in favourites:
        colors = LOOKS[name][1]
        image = render(art.logo(lines, colors[1] if name != "Radio Ostdamm" else colors[2], style))
        logo = lena.upload("/api/upload-logo", "logo", image, type="logo")["id"]
        entry = known.get(name) or {}
        if not entry.get("id"):
            entry = lena.send("POST", "/api/artists", {"name": name})
        ids[name] = entry["id"]
        data = {"name": name, "logo": logo, "followed": True}
        lena.send("PUT", f"/api/artists/{entry['id']}", data)

    # Die Neuigkeiten sind schon gelesen.
    news = (
        *("setlists", "songs", "push", "reminders", "calendar", "recap", "tickets"),
        *(
            "setlist-videos",
            "event-changes",
            "schedule",
            "shared-shows",
            "band-card",
            "schedule-friends",
        ),
    )
    lena.send("PUT", "/api/kv/news", {"seen": dict.fromkeys(news, True)})
    _seed_services(cal, lena.id, ids, main_tour)
    return {"tour": main_tour["id"], "beach": beach["id"], "thumbs": thumbs, "calendar": cal}


# ── Antworten fremder Dienste ─────────────────────────────────────────────────

SONGS = {
    "Nachtpfand": [
        "Zündfunke", "Pfandflaschenkönigin", "Unter Strom", "Letzte Bahn", "Kein Netz",
        "Leuchtstoff", "Halb vier", "Sperrstunde", "Tausend Volt", "Bordstein", "Dynamo",
        "Neonregen", "Hinterhof", "Sicherung raus", "Bis es hell wird",
    ],
    "Orbit Kiosk": [
        "Spätverkauf", "Schwerelos anschreiben", "Umlaufbahn", "Kassensturz", "Saturn hat zu",
        "Wegbier", "Rückgeld", "Letzte Runde",
    ],
    "Fuchsbau Nord": [
        "Unterm Asphalt", "Dämmerung", "Zwei Ausgänge", "Reviermarke", "Winterfell", "Bau",
    ],
}  # fmt: skip


def _seed_services(cal: Calendar, user_id: str, ids: dict, tour: dict) -> None:
    import db
    import events
    import services
    import setlists

    for n, (band, titles) in enumerate(SONGS.items()):
        mbid = str(uuid.uuid4())
        found = [{"mbid": mbid, "name": band, "disambiguation": ""}]
        services.write_cache(f"artists/{setlists.text_key(band)}", found)
        shows = []
        for i in range(8):
            # Jeder Abend etwas anders, sonst wären alle Songs gleich sicher.
            skipped = {(i * 5 + 3) % len(titles), (i * 3 + 7) % len(titles)} if i % 3 else set()
            keep = {0, 2, len(titles) - 1}
            shows.append(
                {
                    "day": (cal.today - timedelta(8 + i * 2)).isoformat(),
                    "tour": tour["tour_name"] if n == 0 else "",
                    "venue": f"demo{i}",
                    "city": ("Wien", "Zürich", "Graz", "Bern")[i % 4],
                    "url": "https://www.setlist.fm/",
                    "songs": [
                        [title, None, n == 0 and k >= len(titles) - 2]
                        for k, title in enumerate(titles)
                        if k in keep or k not in skipped
                    ],
                }
            )
        services.write_cache(f"artist/{mbid}/setlists?p=1", {"total": 8, "shows": shows})
        lengths = {setlists.text_key(t): 200 + 13 * (k % 7) for k, t in enumerate(titles)}
        services.write_cache(f"lengths/{mbid}", {"seconds": lengths, "failed": False})

    dates = [
        {
            "productId": f"9000000{i}",
            "date": day,
            "name": "Afterglow, Zusatztermine",
            "time": "20:00",
            "city": city,
            "venue": venue,
            "link": None,
        }
        for i, (day, city, venue) in enumerate(
            (
                (cal.month(3, 5, 2), "Hamburg", "Kesselsaal"),
                (cal.month(3, 6, 2), "Bremen", "Speicher Elf"),
                (cal.month(3, 3, 3), "Köln", "Zeche Rheinblick"),
            )
        )
    ]
    with db.write_session() as s:
        payload = {
            "artist_id": ids["Lumen Quay"],
            "artist": "Lumen Quay",
            "dates": dates,
            "total": len(dates),
        }
        events.create_notification(s, user_id, "new_dates", payload=payload)
        single = {
            "artist_id": ids["Radio Ostdamm"],
            "artist": "Radio Ostdamm",
            "dates": [
                dates[0]
                | {"productId": "90000009", "name": "Sendeschluss Tour", "city": "Leipzig"}
                | {"venue": "Kuppelsaal West", "date": cal.month(4, 4, 1)}
            ],
            "total": 1,
        }
        events.create_notification(s, user_id, "new_dates", payload=single)
