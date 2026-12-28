# Changelog

## 0.11.1

- Bandkarte: Tippe auf einen Bandnamen und sieh alle deine Abende mit der Band samt Bewertungen. Mit
  Key für setlist.fm steht dort auch, welche Songs du schon live gehört hast und wie oft. In der
  Artist-Liste öffnet ein Klick jetzt ebenfalls die Bandkarte; Name und Bilder bearbeitest du dort über
  den Stift.
- Ticketfotos: Die App schneidet das Ticket aus dem Foto aus und zieht es gerade, auch mit Knick oder
  Biegung. Die Ecken lassen sich von Hand korrigieren, und auch schon gespeicherte Fotos kannst du
  zuschneiden. Unter „Meine Tickets“ blätterst du deine Sammlung jetzt als Stapel durch.
- Gemeinsame Konzerte: Im Tab „Freunde“ zeigt „Gemeinsam“ für jeden Freund, wo ihr schon zusammen wart
  und was als Nächstes ansteht. Events, die jemand vor Freunden verbirgt, bleiben verborgen.
- Festival-Spielplan mit Freunden: Gib deine Auswahl für deine Freunde frei, wenn du möchtest, und
  seht, welche Acts ihr zusammen schaut und wo ihr euch trennt. Das klappt auch, wenn jeder das
  Festival selbst angelegt hat.

## 0.11.0

- Verlegt oder abgesagt: Der Server vergleicht deine Konzerte regelmäßig mit Eventim und meldet
  Absagen, neue Termine und neue Orte, auf Wunsch auch als Push. Neue Angaben übernimmst du beim Termin
  mit einem Klick. Das klappt bei allen Terminen, die von Eventim stammen oder einen
  Eventim-Ticketlink haben.
- Meine Tickets: Halte beim Termin fest, ob das Papierticket schon da ist und wo es liegt, und lege
  Fotos für deine Sammlung ab. Ein PDF oder QR-Code für den Einlass ist möglich und öffnet sich über
  HTTPS auch ohne Netz. Alles findest du im Menü unter „Meine Tickets“, und nur du siehst es.
- Wichtig zum Backup: Die Datei enthält jetzt auch deine Ticketfotos und Codes. Gib sie nicht weiter.
- Festival-Spielplan: Lege beim Festival den Spielplan an, wähle aus, wen du sehen willst, und sieh
  Überschneidungen auf einen Blick. Jede Bühne hat ihre eigene Farbe. Aus dem Bild des Veranstalters
  liest die App Bands, Bühnen und Zeiten selbst aus, direkt auf deinem Gerät. Prüfe das Ergebnis vor
  dem Speichern.
- Jahresrückblick: Dein Konzertjahr zum Durchwischen, mit Zahl der Shows, bestem Abend, Städten und
  Ausgaben. Dazu gibt es ein Bild zum Teilen; Ausgaben stehen nur darauf, wenn du sie einschaltest. Du
  findest ihn im Tab „Shows“ und im Menü.
- Kalender-Abo: Unter „Mein Konto“ kannst du einen Abo-Link erstellen. Deine Kalender-App zeigt damit
  deine Konzerte und hält sie von selbst aktuell. Du wählst, welche Termine erscheinen, und kannst den
  Link jederzeit ungültig machen. Für Google Kalender muss die App aus dem Internet erreichbar sein.
- Sensoren für Home Assistant: „Nächstes Konzert“ und „Tage bis zum Konzert“ für Dashboards und
  Automationen. Einrichten unter „Mein Konto → Home Assistant“, Anleitung in der Dokumentation.
- Erinnerung per Push am Tag vor dem Konzert, mit Ort, Uhrzeit und erwarteter Setlist. Am Tag danach
  fragt die App, wie es war. Für Termine mit „Tickets gekauft“, abschaltbar unter „Mein Konto“.
- Setlist anhören: Unter „Setlists“ spielt „Anhören“ die Songs einer Band der Reihe nach als
  YouTube-Liste ab, zum Einhören vor dem Konzert oder zum Erinnern danach. Dafür müssen die Keys für
  setlist.fm und YouTube eingetragen sein.
- Termine mit eigenem Ticket lassen sich gleich nach dem Konzert bewerten, auch wenn die Tour noch
  läuft.
- Neuigkeiten: Das Popup zeigt jedes neue Feature in einer Zeile, das Wichtigste zuerst. Tippe darauf,
  um mehr zu lesen.
- 3D-Straße: Ein anderes Farbschema oder eigene Farben gelten sofort für die ganze Straße, ohne die
  App neu zu laden.
- iCal-Export: Mehrtägige Festivals enden nicht mehr einen Tag zu früh.

## 0.10.0

- Die Schriften kommen jetzt von deinem eigenen Server. Beim Öffnen der App erfährt Google nichts mehr.
- Google Maps in den Event-Details lädt erst, wenn du „Karte anzeigen“ antippst. Danach erscheinen
  weitere Karten direkt, bis du die App neu lädst.
- Kalender: Lange Namen machen ihre Spalte nicht mehr breiter, sondern werden abgekürzt. Das
  Wochenende ist wieder ganz zu sehen, auch am Handy.
- 3D-Straße: Bei mehreren Terminen eines Acts steht auf jedem Schild das richtige Datum.
- Python-Pakete aktualisiert.

## 0.9.0

- Push-Benachrichtigungen: Dein Gerät meldet sich bei neuen Terminen, Ticket-Anfragen, geteilten
  Events, Freundschaftsanfragen und Songs des Monats, auch wenn die App zu ist. Schalte sie unter
  „Mein Konto“ auf jedem Gerät ein und wähle aus, was dich interessiert. Das geht nur mit Anmeldung
  und über HTTPS, auf iPhone und iPad muss die App außerdem auf dem Home-Bildschirm liegen.
- Neue Eventim-Termine deiner Favoriten sucht jetzt der Server, etwa alle sechs Stunden. Bisher
  musste die App dafür länger geöffnet sein.
- Backup: Bewertungen und Bilder bleiben beim Wiederherstellen erhalten. Die Bilder stecken jetzt in
  der Backup-Datei, ältere Backups enthalten sie noch nicht. Lege dir deshalb am besten ein neues an.
- Karte: Die Positionen der Venues liegen auf dem Server und gelten für alle Konten, auch von Hand
  korrigierte. Gelöschte Markierungen bleiben gelöscht.
- Neues Logo. Eine installierte App zeigt eventuell noch eine Weile das alte. Android übernimmt das
  neue nach einiger Zeit von selbst oder fragt vorher nach. Auf iPhone und iPad musst du die App vom
  Home-Bildschirm entfernen und neu hinzufügen, dich danach wieder anmelden und Push neu einschalten.
- Die App lädt schneller: Daten werden komprimiert übertragen, Karte und 3D-Straße erst beim Öffnen
  geladen. Die Bibliotheken dafür kommen vom eigenen Server, der Start hängt nicht mehr von unpkg.com ab.
- Bilder werden beim Hochladen geprüft und große verkleinert. Bilder, die nirgends mehr verwendet
  werden, löscht der Server nach sieben Tagen.
- Menü am Handy: Beim Öffnen sollte die Seite dahinter nicht mehr kurz aufblitzen.
- Hinweis: In ein Dashboard von Home Assistant lässt sich die App nur einbetten, wenn die Anmeldung
  aktiv ist und beide unter demselben Hostnamen oder derselben Domain laufen. Mehr dazu steht in der
  Dokumentation des Add-ons.
- Das Add-on wird jetzt genau aus dem Stand seiner Version gebaut, mit fest vorgegebenen
  Abhängigkeiten.
- Das Skript für den Umzug von PostgreSQL zu SQLite übernimmt auch die Songs des Monats.

## 0.8.2

- Die Bedienung ist jetzt fließend animiert: Die Markierung in der Tab-Leiste und in Umschaltern
  gleitet zum neuen Eintrag, Schalter und Häkchen federn, Knöpfe geben beim Drücken leicht nach.
- Listen blitzen nicht mehr bei jeder Änderung neu auf. Beim Filtern und Sortieren gleiten die Karten
  an ihren neuen Platz.
- Tab-Inhalte und Kalendermonate gleiten in die Richtung des Wechsels herein. Favoriten, Setlists und
  unbewertete Events klappen weich auf und zu, ebenso Fenster, Menü und Benachrichtigungen.
- Beim Bewerten federn die Balken hoch, die Diagramme in „Shows“ wachsen beim Öffnen.
- Leere Kästchen sind wirklich leer, bisher war darin schwach ein Häkchen zu sehen.
- Ist am Gerät „Bewegung reduzieren“ eingestellt, bleibt alles ruhig.

## 0.8.1

- Shows: Der Hinweis auf unbewertete Events nennt nur noch Events, für die du Tickets gekauft hast.
- Das Suchfeld oben heißt jetzt kurz „Eventim-Suche“ und ist am Handy etwas breiter.
- Shows: Die Scrollleiste in den Diagrammen verdeckt die Zahlen hinter den Balken nicht mehr.

## 0.8.0

- Song des Monats: Eine Leiste oben im Tab „Freunde“ zeigt, welche Songs du noch nicht gehört
  hast (farbiger Rand, vorne) und welche schon (grauer Rand). Antippen springt zum Song. Als
  gehört gilt er, sobald du ihn abspielst oder auf YouTube öffnest. Das siehst nur du.
- Karten und Suchtreffer zeigen das Vorschaubild des Videos. Es kommt über deinen eigenen
  Server, der Browser verbindet sich weiterhin erst beim Abspielen mit YouTube.
- Karten in einer Reihe sind gleich hoch.
- Konzertliste aufgeräumt, vor allem am Handy: Jede Karte ist gleich aufgebaut, mit einer Zeile je
  Termin. Filter und Sortierung brechen nicht mehr um, die Sortierung ist jetzt ein Menü. Lange
  Touren zeigen höchstens vier Termine, deine markierten zuerst; der Rest steht in der Detailansicht.
- Neue Navigation: Am Handy schwebt unten eine durchscheinende Leiste mit Symbolen, auf Tablet und
  Computer steht links eine Säule mit Menü, Tabs, Benachrichtigungen und deinem Profilbild.
- Die Kopfzeile bleibt beim Scrollen stehen. Das Datum über der Straße ist auch im hellen Design lesbar.
- Filter sehen überall gleich aus. In „Shows“ sind Gruppierung und Sortierung jetzt zwei Menüs.
- „Shows“ neu aufgebaut: Jede Bewertung ist eine Zeile mit farbiger Note, unterteilt nach Bewertung
  oder Jahr. „Nach Event“ zeigt je Show eine Karte mit Poster und allen bewerteten Acts. Die
  Diagramme liegen am Handy nebeneinander zum Wischen, ihre Einträge öffnen sich direkt am Balken.
- Shows: Eine Bewertung zählt je Event nur noch einmal, auch bei Touren mit mehreren Terminen.
- Shows: Ein Hinweis zeigt vergangene Events, bei denen du noch keinen Act bewertet hast. Aufgeklappt
  führt jedes direkt zum Bewerten.
- Artist-Karte: Auch hier steht jede Bewertung nur noch einmal je Event, und bei Touren mit mehreren
  Headlinern zählen alle.
- Shows: Bei Touren mit mehreren Headlinern erscheinen alle. In der Detailansicht lassen sie sich jetzt
  auch alle bewerten.
- Fehlt ein Support an einem Termin, steht das direkt dort („ohne …“). Wählst du bei einem Termin
  alle Supports ab, gilt er als „ohne Support“.
- Favoriten stehen in Events in der Akzentfarbe statt in Gold mit Stern.

## 0.7.0

- Setlists in der Eventkarte: was gespielt wurde, oder vor dem Konzert, was voraussichtlich
  kommt. Gibt es zur Tour noch keine Setlist, wird sie je Band aus den letzten Touren geschätzt,
  passend zur Spielzeit: Haupt-Support 45 min, weitere Bands 30 min. Dafür zählt die Reihenfolge
  der Support Acts im Event.
  Voraussetzung ist ein kostenloser Key von setlist.fm in der neuen Option `setlistfm_api_key`.
- Song des Monats im Tab „Freunde“: Wähle bis Monatsende einen Song, den deine Freunde gehört
  haben sollten. Ab dem 1. ist er für den ganzen Monat dein Song des Monats. Interpret und Titel
  genügen, die App sucht das YouTube-Video und sortiert Live-, Cover- und andere Versionen aus.
  Vor dem Speichern hörst du kurz rein und bestätigst.
  Für die Videosuche ist ein kostenloser YouTube-Key in der neuen Option `youtube_api_key` nötig,
  ohne ihn lässt sich ein eigener Link einfügen.
- Der Docker-Container startet wieder (im Image fehlte seit 0.6.3 eine Datei).
- Neue Kern-Features stellen sich nach der Aktualisierung einmal je Konto in einem Fenster vor.

## 0.6.4

- Eventim-Events werden jetzt über ihre Eventim-ID als doppelt erkannt, auch nach Änderungen an Venue oder Name. Doppelte Events lassen sich direkt in der Eventkarte zusammenlegen.

## 0.6.3

- Neuer Tab „Freunde“: Freundschaften anfragen, annehmen und beenden, auch direkt aus
  den Benachrichtigungen. Freunde sehen gegenseitig ihre Events in einer gemeinsamen
  Liste, mit Avataren der Freunde, die das Event in ihrer Liste haben.
- Mit „In Freundschafts-Feed unsichtbar“ im Event-Editor lässt sich ein Event vor den
  eigenen Freunden verbergen. Die Einstellung gilt nur für dich.
- Beim Teilen stehen Freunde vor den übrigen Personen.
- Eventkarten zeigen „Tickets gekauft“ statt nur „Tickets“.

## 0.6.2

- Bewertungen von mehreren Geräten überschreiben sich nicht mehr gegenseitig. Klappt
  das Speichern nicht, versucht es die geöffnete App von selbst erneut.
- Die Seiten sind am Handy nicht mehr breiter als der Bildschirm. Auch Kartenfilter,
  Bewertungsleisten, Export und Venue-Liste passen jetzt hinein.
- Benachrichtigungen zu Favoriten werden auf dem Server gespeichert und damit auf
  allen Geräten angezeigt.

## 0.6.1

- Favoriten sind in der Konzertliste nur noch im Lineup hervorgehoben, nicht mehr in
  der Kopfzeile mit dem Tournamen.
- Die Karte ist bei dunklem Hintergrund dunkel und bei hellem hell, auch mit eigenen
  Farben.
- Unter Kalender und 3D-Straße zeigt ein Zeitstrahl alle Events des Jahres.

## 0.6.0

- Die installierte App aktualisiert sich nach einem Update selbst. Cache leeren oder
  mehrfaches Neustarten ist nicht mehr nötig.
- Beim Einfügen eines Bildes mit Strg+V fragt ein Festival, ob es Poster oder
  Festival-Logo werden soll.
- Festivals zeigen in der Konzertliste so viele Bands, wie Platz haben.
- Favoriten sind in Lineups golden mit Stern hervorgehoben und stehen bei Festivals
  zuerst.
- Die 3D-Straße im Kalender lässt sich durch Wischen und Ziehen bedienen. „Nächstes
  Event“ bleibt nicht mehr am selben Event hängen.
- Einheitliche Pfeile in allen Sortiermenüs.
- „Artist hinzufügen“ bei den Favoriten durchsucht auch die Artist-Liste und legt
  Artists an, die es bei Eventim nicht gibt. Nach dem Anlegen öffnet sich die Karte
  für Logo und Foto.
- Die Artist-Karte schlägt Logos und Bandfotos vor (Quellen: TheAudioDB und Deezer,
  dorthin wird der Artist-Name übertragen). Ein Logo öffnet direkt den Editor.
- Kopierte Bilder lassen sich per Knopf einfügen, auch am Handy (nur über HTTPS).
- Ein gewähltes Bandfoto geht beim Bearbeiten des Logos nicht mehr verloren.

## 0.5.0

- **Wichtig:** Vor dem Update ein Backup des Add-ons anlegen.
- **Wichtig:** Geteilte Events gehören jetzt allen Beteiligten gleichermaßen: Wer
  ein Event bisher nur ansehen durfte, kann es nun auch bearbeiten und
  weiterteilen. Löschen entfernt ein Event nur noch aus der eigenen Liste.
- Zwei Notizfelder: „Weitere Informationen“ sehen alle Beteiligten, „Persönliche
  Notizen“ nur man selbst. Bisherige Notizen nicht geteilter Events stehen jetzt
  unter „Persönliche Notizen“, die geteilter Events bleiben gemeinsam.
- Profil mit Vorname, Nachname und Profilbild. Fehlt der Vor- oder Nachname, fragt
  die App einmal danach.
- Events zeigen, wer sie auf der Merkliste oder Tickets dafür hat.
- Tickets für andere eintragen: Die andere Person wird gefragt und kann annehmen
  oder ablehnen. Doppelte Events lassen sich dabei zusammenlegen.
- Geteilt wird nur noch innerhalb der App mit vorhandenen Konten. Die
  Einladungslinks zu Events (`/invite/…`) entfallen.
- Benachrichtigungen über geteilte Events und Ticket-Anfragen. Hinweise auf neue
  Versionen entfallen, Updates zeigt Home Assistant an.
- Künstler und Venues aus Events landen automatisch im gemeinsamen Katalog.
  Andere Groß- und Kleinschreibung oder die Stadt im Venue-Namen erzeugen keine
  Duplikate mehr. Vorhandene Duplikate kann der Admin zusammenführen.
- Der Admin sieht die Größe der Datenbank. Das Design-Tool ist nur noch für ihn
  erreichbar.

## 0.4.0

- **Wichtig:** Vor dem Update ein Backup des Add-ons anlegen.
- **Wichtig:** Alle Geräte müssen sich einmal neu anmelden, mit dem
  Benutzernamen `admin` und dem bisherigen Passwort.
- Benutzerkonten: Der Admin lädt weitere Personen per Link ein. Jedes Konto hat
  eigene Events, Tags, Bewertungen und Favoriten.
- Events lassen sich mit anderen Konten teilen, zum Ansehen oder zum Bearbeiten.
- Alle bisherigen Daten gehören nach dem Update dem Konto `admin`.
- Eine neue Option `password` setzt das Passwort des ersten Admin-Kontos zurück.
- Behoben: Die Option `database_url` (PostgreSQL) wurde nicht an die App
  weitergegeben. Wer sie gesetzt hat, arbeitete bisher unbemerkt mit einer
  Datenbank im Container, die bei Updates verloren geht. In diesem Fall vor dem
  Update in der App unter **Backup** exportieren und danach importieren.

## 0.3.0

- **Wichtig:** Nach dem Update muss in der Add-on-Konfiguration die neue Option
  `password` (mindestens 10 Zeichen) gesetzt werden, vorher startet das Add-on
  nicht.
- Anmeldung mit Passwort. Jedes Gerät bleibt ein Jahr ab der letzten Nutzung
  angemeldet.
- Einladungslinks funktionieren nur noch nach Anmeldung.
- Erscheint die App nach dem Update leer, einmal neu laden (alter
  Zwischenspeicher im Browser).

## 0.2.0

- Konzertliste-Redesign
- Festival-Import
- Eventim-Fix

## 0.1.0

- Erstes Home-Assistant-Add-on.
- SQLite als Standard-Datenbank im persistenten `/data`-Ordner.
- Port-basierter Zugriff (Standard `8069`) über die WebUI-Weiterleitung.
- Optionen: `log_level`, `database_url` (optional für PostgreSQL).
