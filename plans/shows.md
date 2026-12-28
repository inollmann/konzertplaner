# Shows-Liste (0.8.0)

Vom Nutzer abgenommen am 25.12.2026 („A und B kombinieren“).

## Daten
- Eine Bewertung gehört zu Event + Act und erscheint genau **einmal**, in der Liste wie in den Diagrammen.
- Es zählt der vergangene Termin, der für einen selbst mit `tickets` markiert ist (bei mehreren der erste), sonst der erste vergangene, sonst der erste Termin (keine Bewertung geht verloren).
- Alle Headliner zählen (`Tour.artist` ist eine Liste). Welche Acts ein Event hat, kommt aus derselben Quelle wie die Bewertungen in der Detailansicht.

## Ansicht A: Zeilen je Act (alle Gruppierungen außer „Nach Event“)
- Note als farbiges Feld (`pipColor`, weiße Zahl), Act-Name in Bebas Neue.
- Handy und Tablet: darunter eine graue Zeile „Datum · Stadt · Tour/Festival“. Breit: feste Spalten Act, Tour/Festival/„mit <Headliner>“, **Stadt** · Venue, Datum (einzeilig).
- Hat der Act selbst als Headliner gespielt, steht nur der Tourname dabei, sonst „mit <Headliner>“ bzw. der Festivalname.
- Zeilen eines Abschnitts liegen in einem gemeinsamen Kasten mit Trennlinien.
- Überschriften wie die Monate der Konzertliste, dahinter klein die Anzahl („3 Acts“, „1 Act“). Ohne Gruppen folgen sie der Sortierung: Bewertung → „10 von 10“, Datum → Jahr, Preis und Name → keine Überschriften. Mit Gruppen: Name der Gruppe.
- Bei Sortierung nach Preis steht der Preis in der Zeile. „Name: A–Z“ sortiert nach dem Act.

## Ansicht B: Karte je Show (Gruppierung „Nach Event“)
- Karte wie in der Konzertliste: Poster links (`cover`, ohne Poster das Musiksymbol), Datum (Festival: Zeitraum und Kennzeichnung), Titel, Tourname, **Stadt** · Venue, Preis. Darunter alle bewerteten Acts mit Balken und Note, in der Reihenfolge des Events.
- Mehrspaltig, wo Platz ist. Sortierung nach Bewertung = bester Act, dann Durchschnitt. Überschriften: bei Sortierung nach Datum die Jahre („3 Shows“, „1 Show“), sonst keine.

## Diagramme
- Bis 900 px nebeneinander zum Wischen, die nächste Karte ragt sichtbar an; Karten gleich hoch, viele Städte scrollen in der Karte. Darüber drei Spalten wie bisher.
- Die Einträge hinter einem Balken öffnen sich direkt am Balken, auch wenn die Seite gescrollt ist (`position: fixed` darf keinen Scroll-Versatz bekommen).

## Allgemein
- Zeile und Karte sind bedienbare Knöpfe und öffnen wie bisher das Event. Favoriten stehen in der Akzentfarbe wie in der Konzertliste.
- Gleiche Preis- und Datumsformate wie in der Konzertliste. Datumsangaben ohne Zeitzonenfehler (`parseDate`).

## Hinweis auf unbewertete Events
- Unter der Bedienleiste ein ruhiger, einzeiliger Kasten: „3 vergangene Events sind noch nicht bewertet“ (Einzahl: „1 vergangenes Event ist noch nicht bewertet“). Antippen klappt eine Liste auf (Datum, Titel, Stadt; neueste zuerst). Antippen eines Events öffnet die **Detailansicht**, weil dort bewertet wird.
- Gemeint sind vergangene Events, bei denen sich etwas bewerten lässt und **kein einziger** Act bewertet ist. Ist mindestens einer bewertet, kein Hinweis: Supports kann man verpasst haben.
- Vergangen heißt: genau dann, wenn die Detailansicht das Bewerten anbietet (`canRate()`), bei Terminen mit eigenem Ticket also schon, während die Tour noch läuft.
- Nur Events mit eigener Markierung `tickets` („Tickets gekauft“) an mindestens einem Termin. Ohne Markierung oder nur auf der Merkliste: kein Hinweis (seit 0.8.1).
- Kein Hinweis auf Festivals ohne eingetragene Bands: Dort gibt es nichts zu bewerten.
- Folgt dem Umschalter „Alle / Konzerte / Festivals“. Ohne solche Events ist der Kasten nicht da. Er erscheint auch, wenn noch gar nichts bewertet ist.
- Nach einer Bewertung verschwindet das Event sofort aus der Liste; der Kasten bleibt dabei aufgeklappt.

## Künstlerkarte
- Bewertungen in der Karte und im Katalog zählen wie hier: einmal je Event, mit dem maßgeblichen Termin (`ratedConcert`), alle Headliner. Gemeinsame Auswertung statt doppeltem Code.
