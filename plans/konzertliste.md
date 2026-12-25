# Konzertliste: ruhiger Aufbau (0.8.0)

Ziel: feste Struktur statt inkonsistenter Umbrüche, vor allem am Handy.

## Bedienleiste
- Anstehend/Vergangen als Umschalter, Filter (Konzerte, Festivals, Tickets, Merkliste), Sortierung
  als ein natives Auswahlmenü (4 Werte wie bisher), Liste/Posterwand.
- Ab 1101 px eine Zeile. Darunter zwei: Umschalter, Sortierung, Ansicht; dann die Filter in einer
  Zeile, die notfalls seitlich scrollt und nie umbricht.
- Handy (bis 640 px): Sortierung nur mit kurzem Text („Datum“/„Preis“ und Pfeil der Richtung), bei der
  Ansicht nur der Knopf zur jeweils anderen, Filter ohne Icons.
- Andere Tabs behalten ihre Filterleiste unverändert. Es gibt nur eine `#filter-bar`.

## Karte
- Kopf: Countdown klein und grau (Festival: „Festival ·“ davor), Titel (max. 2 Zeilen), Tourname
  (1 Zeile, gekürzt), „mit A, B, C“ bzw. Bands des Festivals (Favoriten zuerst, max. 2 Zeilen).
  Bandnamen werden nicht umbrochen, außer ein einzelner Name ist breiter als die Zeile.
- Je Termin eine Zeile mit festen Spalten: Datum mit Wochentag (auch am Handy), „**Ort** · Halle“,
  darunter Uhrzeit · Preis; der Preis ist der Ticketlink, ohne Preis heißt der Link „Tickets“.
  Rechts die Freunde (nicht man selbst) und höchstens ein Status: Tickets vor Merkliste.
  Zu lange Texte werden gekürzt. Das Jahr erscheint nur, wenn es nicht zur Monatsüberschrift passt
  oder es keine gibt (Sortierung nach Preis). Vergangene Termine einer laufenden Tour sind blass.
- Höchstens 4 Termine: mit Status zuerst, dann die nächsten anstehenden; angezeigt nach Datum. Der
  Rest steht als „+ N weitere Termine“ und in der Detailansicht. Aktive Tag-Filter gelten wie bisher.
- Ab 3 Terminen liegen sie unter Poster und Kopf über die ganze Breite, ab 641 px zweispaltig.
  Am Handy liegen Termine immer unter Poster und Kopf.
- Poster: `object-fit: cover`, füllt seine Fläche immer ganz, kein unscharfer Rand.

## Supports je Termin
- Im Kopf stehen die Supports, die bei mindestens einem der gefilterten Termine dabei sind; bei einem
  einzigen Termin nur dessen Supports.
- Weicht ein Termin ab: dritte Zeile „ohne X“; fehlen mehr als dabei sind, „nur mit Y“; „ohne Support“.
- `Concert.no_support` (bool, Standard false): ausdrücklich niemand dabei. Leeres `support_present`
  ohne das Feld heißt weiter „nicht angegeben“ (alle Supports der Tour). Der Editor setzt es, wenn die Tour
  Supports hat und beim Termin alle abgewählt sind. Bei „nicht angegeben“ sind im Editor alle angehakt,
  sonst würde bloßes Speichern „ohne Support“ daraus machen.

## Favoriten
- Kein Stern, kein Gold: Der Name steht in `--accent`, in Karten und Detailansicht (auch im Titel).
  Für Screenreader und Tooltip „In deinen Favoriten“. In „ohne X“ nicht einfärben.
