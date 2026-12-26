# Konzertplaner Home Assistant Add-on

Verpackt den [Konzertplaner](https://github.com/inollmann/konzertplaner) als
Home Assistant Add-on. Die App-Quelle wird beim Build aus dem Repository
geklont; die Daten liegen in einer SQLite-Datenbank im persistenten
`/data`-Ordner.

Siehe [DOCS.md](DOCS.md) für Installation, Konfiguration und Zugriff.

## Struktur

| Datei | Zweck |
|---|---|
| `config.yaml` | Add-on-Metadaten (Name, Ports, Optionen, Schema). |
| `Dockerfile` | Baut das Add-on; klont den Tag der Version und installiert die Abhängigkeiten. |
| `run.sh` | Liest `/data/options.json` und startet die App. |
| `translations/` | Beschriftungen der Optionen (en/de). |

Der Build-Kontext eines HA-Add-ons ist ausschließlich dieser Ordner. Da die
Anwendung im Repository-Root liegt, wird sie im `Dockerfile` per `git clone`
geholt, und zwar vom Tag `v<version>` (die Version aus `config.yaml`). Fehlt der
Tag, wartet der Build etwa drei Minuten und bricht dann ab. Mit
`--build-arg KP_REF=<tag-oder-branch>` lässt sich etwas anderes bauen.

## Neue Version veröffentlichen

1. Dieselbe Version in `pyproject.toml` und `homeassistant/config.yaml` eintragen,
   danach `uv lock` ausführen (übernimmt sie in `uv.lock`).
2. `CHANGELOG.md` ergänzen.
3. Nach `main` pushen oder mergen. Der Workflow „Release tag“ prüft die Versionen
   und legt den Tag `v<version>` an, falls es ihn noch nicht gibt.

Home Assistant bekommt nur, was im Tag steht. Bestehende Tags werden nie
verschoben: Auch eine kleine Korrektur braucht eine neue Version. Den Tag nicht von
Hand anlegen.
