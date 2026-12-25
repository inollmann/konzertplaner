# Animationen

Ziel: Die Bedienung fühlt sich fließend an. Animationen erklären, was passiert (woher, wohin), und halten nie auf.

## Regeln

- Kurz: Rückmeldung beim Tippen 100–150 ms, Wechsel 200–260 ms, die gleitende Markierung höchstens 360 ms. Nichts blockiert Eingaben: Der neue Zustand gilt sofort, nur das Bild gleitet nach.
- Jede Animation ist unterbrechbar. Schnelles Tippen startet von der aktuellen Lage, nicht von vorn.
- Nichts wird leer: Neue Inhalte beginnen halb sichtbar (40 %), sonst blinzelt der Bildschirm beim Wechsel.
- Kein Nachzeichnen ohne Grund: Ändert sich am Bild nichts, bewegt sich nichts (z. B. Bewertung bei offener Detailansicht, Abgleich im Hintergrund).
- Bevorzugt `transform` und `opacity`. Ausnahme sind kleine Flächen: Breite der Tab-Leiste, Höhe beim Aufklappen.
- `prefers-reduced-motion`: keine Bewegung. Das CSS regelt das global; Animationen aus JavaScript prüfen es selbst.
- Keine Bibliothek. Fehlt `Element.animate` (Tests, alte Browser), gilt einfach der Endzustand.
- Ruhezustand immer rein per CSS. JavaScript zeigt nur den Übergang und räumt danach alles weg (Klassen, Elemente, Inline-Stile), auch bei Abbruch.

## Zeiten und Kurven (style.css, `:root`)

- `--ease-glide: cubic-bezier(.32,.72,0,1)` für Wechsel und Einblenden
- `--ease-spring: cubic-bezier(.34,1.45,.64,1)` für kleine Rückmeldungen (Schalter, Haken, Bewertung)
- `--dur-glide: .34s`

## Bausteine (`static/js/motion.js`, ohne Kenntnis der App)

- `glide(find, change)`: gleitende Markierung hinter der aktiven Schaltfläche. Siehe unten.
- `flip(container, selector, key, render, {enter})`: Elemente mit gleichem Schlüssel gleiten nach dem Neuzeichnen an ihre neue Lage, neue blenden ein. Nur Elemente nahe dem sichtbaren Bereich. Weite Wege (über 420 px) werden zu Einblenden mit kurzem Weg.
- `expand(el, open)`: Höhe auf- und zuklappen; setzt `hidden` beim Schließen erst am Ende. Zuklappen während des Aufklappens und umgekehrt beginnt bei der aktuellen Höhe.
- `resize(el, change)`: Inhalt eines offenen Bereichs tauschen, die Höhe gleitet mit.
- `slideIn(el, {x, y})`: kurzes Hereingleiten mit Einblenden.
- `play(el, keyframes, options)`, `pop(el)`: einzelne Animation, kurzes Aufspringen.

### Gleitende Markierung

Im Ruhezustand trägt die aktive Schaltfläche ihren Hintergrund selbst (wie bisher). Nur während des Wechsels bekommt der Behälter die Klasse `is-gliding` (aktiver Hintergrund aus) und ein Element `.glide`, das von der alten zur neuen Lage gleitet. So braucht es keine Nachführung bei Größenänderungen.

Tab-Leiste am Handy: Der neue Tab wird breiter, weil sein Name erscheint, der alte schmaler. Vor und nach dem Wechsel werden alle Tabs gemessen, dann laufen ihre Breiten von alt nach neu, alle mit derselben Kurve und Dauer wie die Markierung. Weil alle Breiten linear im selben Fortschritt laufen, passen Leiste, Tabs und Markierung in jedem Moment zusammen. Die Symbole dürfen nicht springen: Ihr Versatz im Knopf wird ausgeglichen. Der Name blendet ein, abgeschnitten an der Tab-Kante.

Säule links: Breiten sind gleich, die Markierung gleitet senkrecht.

## Stellen

| Wo | Was |
|---|---|
| Tab-Leiste, Säule | gleitende Markierung |
| Umschalter (`.list-when`): Konzertliste, Shows, Freunde | gleitende Markierung |
| Tab-Inhalt | gleitet 14 px in Richtung des Wechsels ein (Handy seitlich, Säule senkrecht), nur Einblenden, kein Ausblenden |
| Schalter (`.toggle-track`) | Knopf federt, wird beim Drücken breiter |
| Kästchen (`.check-box`) | Haken springt auf |
| Filter-Chips | Farbe weich, leichtes Nachgeben beim Drücken |
| Alle Knöpfe | geben beim Drücken leicht nach (`scale(.96)`) |
| Konzertliste, Shows, Freunde: Filter, Sortierung | Karten gleiten an ihre neue Stelle, neue blenden ein, statt dass alles neu aufblitzt |
| Kalender | Monat gleitet in Blätterrichtung herein |
| Aufklappen: unbewertete Events, Setlists, Favoriten | Höhe |
| Fenster, Detailansicht, Menü, Bild groß | weichere Kurve, auch beim Schließen |
| Benachrichtigungen, Suchergebnisse, Diagramm-Einträge, Kurzinfo | blenden von ihrem Auslöser her ein und wieder aus |
| Zähler an der Glocke | springt kurz auf, wenn er steigt |
| Bewertung | gewählte Balken federn der Reihe nach hoch |
| Diagramme in Shows | Balken wachsen beim Öffnen des Tabs, nicht bei jedem Neuzeichnen |

Bewusst nicht: Zählende Zahlen, Übergänge zwischen Seiten, Bewegung ohne Eingabe (außer beim Zähler), Animationen an Karte und Straße.
