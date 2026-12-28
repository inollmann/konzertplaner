# Konzertplaner

Lokaler Konzert- und Tourplaner als Home-Assistant-App (früher Add-on).

Die App ist eine Flask-Anwendung mit einer reinen JavaScript-Oberfläche. Alle
Daten (Events, Künstler, Venues und Bilder) liegen in einer SQLite-Datenbank im
persistenten `/data`-Ordner des Add-ons und werden dadurch automatisch in
Home-Assistant-Backups mitgesichert.

## Installation

1. In Home Assistant zu **Einstellungen → Apps → App installieren** wechseln.
2. Oben rechts auf das Drei-Punkte-Menü → **Repositories** klicken.
3. `https://github.com/inollmann/konzertplaner` hinzufügen.
4. Die App **Konzertplaner** installieren.
5. Unter **Konfiguration** ein Passwort setzen und die App starten.

## Zugriff

Die Weboberfläche ist nach dem Start über die Port-Weiterleitung erreichbar:

- Von außen: `http://<HA-HOST>:8069`
- Der Button **ÖFFNEN** in der Add-on-Ansicht nutzt die interne Weiterleitung.

Der Host-Port ist in `config.yaml` (`ports: 5000/tcp: 8069`) fest verdrahtet und
nicht über die Add-on-Optionen änderbar. Für einen anderen Port muss dieser Wert
im Repository angepasst werden.

### In ein Dashboard einbetten

Lege unter **Einstellungen → Dashboards** ein Dashboard vom Typ **Webseite** an
oder füge einem Dashboard eine **Webseiten-Karte** hinzu, jeweils mit der Adresse
der App. Du meldest dich darin einmal an. Das klappt unter zwei Bedingungen:

- **Gleicher Hostname oder gleiche Domain:** zum Beispiel
  `homeassistant.local:8123` und `homeassistant.local:8069`, oder
  `ha.example.com` und `konzerte.example.com`. Sonst bleibt die App bei der
  Anmeldung stehen. Bei DynDNS-Anbietern wie DuckDNS zählen zwei eigene Namen
  (`a.duckdns.org` und `b.duckdns.org`) als verschiedene Domains; nimm dort einen
  Namen mit zwei Ports.
- **Beide über HTTPS oder beide über HTTP:** Öffnest du Home Assistant über
  HTTPS, braucht auch die App eine HTTPS-Adresse.

## Konfiguration

| Option | Beschreibung |
|---|---|
| `password` | **Pflicht.** Passwort des ersten Kontos `admin`, mindestens 10 Zeichen. Ohne gültiges Passwort startet das Add-on nicht. |
| `log_level` | Ausführlichkeit der Logs (`trace` … `fatal`). |
| `database_url` | Optional. Leer lassen für die eingebaute SQLite-Datenbank. |
| `setlistfm_api_key` | Optional. Kostenloser Key von [setlist.fm](https://www.setlist.fm/settings/api), zeigt Setlists zu den Konzerten. Ohne Key ist die Funktion ausgeblendet. |
| `youtube_api_key` | Optional. Kostenloser Key für YouTube, sucht zum Song des Monats das passende Video (ohne Key lässt sich ein Link einfügen) und spielt zusammen mit `setlistfm_api_key` Setlists als YouTube-Liste ab. |

### YouTube-Key anlegen

1. In der [Google Cloud Console](https://console.cloud.google.com/) ein Projekt anlegen.
2. Unter **APIs & Dienste → Bibliothek** die **YouTube Data API v3** aktivieren.
3. Unter **Anmeldedaten** einen **API-Schlüssel** erstellen und ihn auf diese API
   beschränken.

Ein Rechnungskonto ist nicht nötig. Es entstehen keine Kosten: Sind die 100 Suchen
pro Tag verbraucht, lehnt YouTube weitere bis zum nächsten Tag ab.

### Anmeldung

- Das erste Konto heißt `admin` und bekommt das Passwort aus der Option
  `password`. Benutzername und Passwort lassen sich in der App ändern.
- Jedes Gerät meldet sich einmal an und bleibt ein Jahr angemeldet. Jede Nutzung
  verlängert diesen Zeitraum. Einzelne Geräte lassen sich in der App abmelden.
- **Passwort vergessen?** Die Option `password` auf einen *neuen* Wert setzen und
  das Add-on neu starten. Das setzt das Passwort des ersten Admin-Kontos zurück
  und meldet dessen Geräte ab. Bleibt die Option unverändert, gilt weiter das in
  der App gesetzte Passwort.
- Nach 5 Fehlversuchen innerhalb von 15 Minuten ist die Anmeldung für die
  betreffende IP-Adresse vorübergehend gesperrt.
- Von unterwegs die HTTPS-Adresse verwenden (z. B. Tailscale Funnel). Der
  direkte Zugriff im LAN über `http://` ist unverschlüsselt, dort wird auch das
  Passwort im Klartext übertragen.

### Weitere Konten und Teilen

- Neue Konten entstehen nur über Einladungslinks, die der Admin in der App
  erstellt. Ein Link gilt 7 Tage und für genau ein Konto. Über einen ähnlichen
  Link setzt der Admin vergessene Passwörter zurück.
- Andere sehen Vorname und Profilbild, bei gleichen Vornamen auch den Anfang des
  Nachnamens. Den Benutzernamen sieht nur der Admin.
- Ein geteiltes Event gehört allen Beteiligten: Jeder kann es bearbeiten und
  weiterteilen. Tags, Bewertungen und „Persönliche Notizen“ hat jeder für sich.
  Auch der Admin sieht nur Events, an denen er beteiligt ist.
- „Aus meiner Liste entfernen“ betrifft nur das eigene Konto. Erst wenn die letzte
  Person ein Event entfernt, wird es gelöscht. Das gilt auch, wenn ein Konto
  gelöscht wird.
- Wer ein Ticket für jemanden mitkauft, kann das im Event eintragen. Die andere
  Person bekommt eine Anfrage und sieht das Event erst, wenn sie annimmt.
- Künstler- und Venue-Katalog sind gemeinsam. Namen aus Events kommen automatisch
  hinein und sind damit für alle Konten sichtbar. Löschen und Duplikate
  zusammenführen darf nur der Admin.
- Events werden nur innerhalb der App mit vorhandenen Konten geteilt. Die früheren
  Einladungslinks zu Events (`/invite/…`) gibt es nicht mehr.

### Push-Benachrichtigungen

- Jede Person schaltet sie in der App unter **Mein Konto** pro Gerät ein und wählt,
  worüber sie informiert werden möchte. Neue Termine, Songs und Erinnerungen kommen
  nur zwischen 9 und 21 Uhr.
- Für Termine mit „Tickets gekauft“ kommt am Tag vorher eine Erinnerung mit Ort und
  erwarteter Setlist (diese nur mit `setlistfm_api_key`) und am Tag danach die Frage
  nach einer Bewertung.
- Das geht nur über die HTTPS-Adresse, nicht über `http://<HA-HOST>:8069`. Auf
  iPhone und iPad muss die App außerdem auf dem Home-Bildschirm liegen (Teilen →
  „Zum Home-Bildschirm“, ab iOS 16.4).
- Der Inhalt ist verschlüsselt. Die Push-Dienste von Google, Apple, Mozilla und
  Microsoft sehen nur, dass und wann eine Nachricht kommt.

### Sensoren für Dashboards und Automationen

Home Assistant kann dein nächstes Konzert und die Tage bis dahin als Sensoren
anzeigen:

1. In der App unter **Mein Konto → Home Assistant** auf **Zugang erstellen** tippen
   und die Konfiguration kopieren. Der Schlüssel darin wird nur dieses eine Mal
   angezeigt.
2. Den Text in die `configuration.yaml` einfügen, zum Beispiel mit der App **File
   editor**. Gibt es dort schon einen Block `rest:`, nur die Zeilen darunter anfügen.
3. Home Assistant neu starten.

| Sensor | Zustand |
|---|---|
| `sensor.nachstes_konzert` | Band oder Festival, sonst „Keines geplant“. Attribute: `date`, `end_date`, `time`, `start` (Beginn mit Zeitzone, nur wenn eine Uhrzeit eingetragen ist), `venue`, `city`, `tour`, `support`, `tickets`, `festival` |
| `sensor.tage_bis_zum_konzert` | Tage bis dahin, `0` am Tag selbst. Ohne geplantes Konzert nicht verfügbar |

- Konzerte, die nur auf der Merkliste stehen, zählen nicht. Mit dem Schalter **Nur
  Konzerte mit Ticket** zählen nur die mit „Tickets gekauft“.
- Home Assistant fragt alle 15 Minuten nach. Die Adresse hinter `resource` ist die,
  unter der du die App gerade geöffnet hast. Kann Home Assistant sie nicht erreichen,
  trage dort `http://<HA-HOST>:8069/api/homeassistant` ein.
- Der Schlüssel öffnet nur diese eine Abfrage. Er gilt, bis du den Zugang in der App
  beendest oder neu erstellst, auch wenn du dein Passwort änderst.
- Für ein zweites Konto die Namen und die beiden `unique_id` ändern.

Beispiel für eine Automation, die am Abend vor dem Konzert erinnert:

```yaml
alias: Morgen ist Konzert
triggers:
  - trigger: time
    at: "18:00:00"
conditions:
  - condition: state
    entity_id: sensor.tage_bis_zum_konzert
    state: "1"
actions:
  - action: notify.notify
    data:
      message: >-
        Morgen: {{ states('sensor.nachstes_konzert') }},
        {{ state_attr('sensor.nachstes_konzert', 'venue') }}
```

### Kalender-Abo

- Unter **Mein Konto** erstellt jede Person einen eigenen Abo-Link. Die Kalender-App
  ruft darüber die Termine ab und bleibt von selbst aktuell. Welche Termine
  erscheinen (Tickets gekauft, Merkliste, ohne Tag), lässt sich dort auswählen.
- Der Link funktioniert ohne Anmeldung: Wer ihn kennt, sieht die Termine. „Neuer
  Link“ oder „Abo beenden“ macht den alten sofort ungültig. Ein neues Passwort
  ändert den Link nicht.
- Das Handy muss die Adresse erreichen, unter der die App beim Kopieren geöffnet
  war. Am besten den Link über die HTTPS-Adresse kopieren. Google Kalender ruft ihn
  von Googles Servern ab, dafür muss er aus dem Internet erreichbar sein.
- Uhrzeiten gelten als deutsche Zeit. Als Dauer sind 3 Stunden eingetragen, weil
  die App kein Ende kennt.

### PostgreSQL verwenden

Statt SQLite kann eine PostgreSQL-Datenbank genutzt werden. Dazu die Option
`database_url` setzen, z. B.:

```yaml
database_url: postgresql+psycopg://user:passwort@host:5432/konzertplaner
```

Zum Übernehmen bestehender PostgreSQL-Daten nach SQLite gibt es das Skript
`scripts/migrate_pg_to_sqlite.py` im Repository.

## Daten & Backup

- Datenbank: `/data/konzertplaner.db` (SQLite, inkl. WAL-Dateien)
- Bilder werden als BLOB in der Datenbank gespeichert.
- Da alles unter `/data` liegt, sind die Daten in jedem HA-Backup enthalten.
- Beim ersten Start von 0.5.0 wird die bisherige Datenbank nach
  `/data/konzertplaner-vor-0.5.0.db` kopiert. Diese Kopien (auch die von 0.4.0)
  bleiben liegen. Der Admin sieht ihre Größe in der App.

## Standalone-Betrieb

Dasselbe Projekt lässt sich unverändert eigenständig hosten (`python main.py`
oder `docker compose up`). SQLite ist dabei ebenfalls der Standard.
