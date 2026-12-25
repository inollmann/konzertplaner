# Schwebende Navigation (0.8.0)

Vom Nutzer abgenommen am 25.12.2026. Ersetzt die Tab-Zeile unter der Kopfzeile.

## Handy (≤ 640 px): Leiste unten
- Schwebende Pille unten in der Mitte, Symbole; nur der aktive Tab zeigt zusätzlich seinen Namen (gefüllt in `--accent`, Text `--btn-text`).
- Tabs: Liste, Kalender, Karte, Shows, Favoriten, Freunde. Jeder Knopf hat `aria-label`/`title` und der aktive `aria-current="page"`.
- **Durchscheinend**: Der Inhalt soll dahinter erkennbar durchschimmern, deutlich mehr als im Entwurf (86 % Deckung). Richtwert: `--surface` mit 55–65 % Deckung, `backdrop-filter: blur(12–16px) saturate(…)` samt `-webkit-`-Präfix. Symbole und Name bleiben hell wie dunkel gut lesbar, auch über Postern (Kontrast der inaktiven Symbole mind. 3:1, dafür notfalls `--text` statt `--muted`). Ohne Unterstützung für `backdrop-filter` oder bei `prefers-reduced-transparency` fast deckend.
- **Platz am Seitenende**: Auf jedem Tab und in jedem Zustand lässt sich so weit scrollen, dass das letzte Element vollständig über der Leiste steht, mit etwas Luft (mind. 12 px). Eine gemeinsame CSS-Variable für Höhe und Abstand der Leiste, inkl. `env(safe-area-inset-bottom)`; kein fester Wert je Tab. Der Platz muss am Ende des *gesamten* Inhalts entstehen, auch wo ein Kind über `main` hinausragt (`#tab-map` hat eine feste Höhe, darunter Legende und nicht gefundene Orte).
- Passt ab 320 px Breite, auch mit dem längsten Namen („Kalender“/„Favoriten“).
- `viewport-fit=cover` in `index.html`; Kopfzeile, Inhalt und Menü halten dann im Querformat Abstand zu `safe-area-inset-left/right` und oben.
- Kopfzeile: „Neues Event“ wird zum quadratischen „+“ (mit `aria-label`), damit die Suche nicht mehr abgeschnitten ist.
- Bei offener Bildschirmtastatur stört die Leiste nicht (ausblenden, solange ein Textfeld außerhalb von Fenstern den Fokus hat und die Tastatur offen ist).

## Ab 641 px: Säule links
- Über die volle Höhe mit 14 px Rand, 62 px breit, voll gerundet. Oben Menü, mittig die Tabs (nur Symbole, Tooltip beim Überfahren und bei Tastaturfokus), unten Glocke (mit Zähler) und eigenes Profilbild (öffnet „Mein Konto“; nur sichtbar, wenn es das Konto auch im Menü gibt).
- Kopfzeile: Logo, Suche, „Neues Event“. Logo, Filter und Inhalt beginnen auf derselben Linie; rechts enden sie ebenfalls gleich.
- Menü- und Glockenknopf gibt es nur einmal im DOM; sie werden per `matchMedia` umgehängt (wie `placeFilterBar`). Das Glocken-Fenster öffnet sich neben der Säule unten statt oben rechts.
- Niedrige Fenster (Handy quer, ab etwa 360 px Höhe): alles bleibt erreichbar, die Säule wird kompakter.

## Beide
- Unter Menü, Fenstern, Lightbox und Hinweisen. Kein horizontales Scrollen.
- Die frei gewordene Höhe der alten Tab-Zeile wird genutzt: Höhenrechnungen mit `174px`/`140px` anpassen (`main`, Kalender/Straße, Karte).

## Filter-Menü überall
- **Kalender, Karte**: dieselben Chips wie in der Konzertliste, am Handy eine wischbare Zeile ohne Symbole. Ohne Beschriftungstexte und Trennstriche. „Anstehend“/„Vergangen“ bleiben auf der Karte einzelne Chips, weil beides zugleich geht.
- **Shows**: Umschalter „Alle / Konzerte / Festivals“ (Aussehen wie `.list-when`), dazu zwei Auswahlfelder wie `.list-sort`: Gruppierung (Ohne Gruppen, Nach Event, Venue, Stadt, Artist, Jahr) und Sortierung (alle sieben bisherigen). Am Handy: Umschalter in voller Breite, darunter die beiden Felder nebeneinander; sie zeigen kurz die *aktuelle* Auswahl.
- **Freunde**: „Anstehend / Vergangen“ als derselbe Umschalter, Personen darunter als wischbare Zeile.
- Vorhandene CSS-Klassen der Konzertliste wiederverwenden, nichts doppelt definieren; nicht mehr gebrauchte Klassen und Funktionen entfernen.
