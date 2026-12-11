# Projekt-Image: `.factory/Dockerfile` auf dem Basis-Image

Hat ein Projekt eine `.factory/Dockerfile`, baut der Runner daraus ein eigenes Job-Image. Es baut auf dem konfigurierten Basis-Image auf (`image` in `factory.config.json`, Standard `software-factory-job:latest`).

> Stand: Das hier beschriebene Verhalten wird parallel in den Tickets zu #52 umgesetzt. Bis zu deren Merge und Rollout gilt noch der alte Bau ohne `--build-arg BASE`.

## So baut der Runner

- Der Runner ermittelt die tatsächliche Image-ID des konfigurierten Basis-Images und gibt ihr vor dem Bau einen eigenen lokalen Tag: `docker tag <Image-ID> sf-base:<base-id12>`. Gebaut wird mit `docker build --build-arg BASE=sf-base:<base-id12>`. So hängt der Bau an genau dieser ID, nicht an einem Namen, der inzwischen woandershin zeigen kann. (Die rohe ID `sha256:…` direkt als `BASE` nimmt BuildKit nicht zuverlässig an.)
- **Empfohlene Form:** `ARG BASE` und `FROM $BASE` (oder `FROM ${BASE}`). Diese Datei wird unverändert gebaut.
- **Ein festes `FROM`** (genau eine Stufe, genau ein `FROM <name>`, z. B. `FROM software-factory-job:latest` oder `FROM node:20`): Der Runner ersetzt es vor dem Bau durch `FROM sf-base:<base-id12>` und schreibt dazu die Meldung `image:from-ersetzt` ins Runner-Log (Repo, alter Name, neue Basis, Hinweis auf `ARG BASE` / `FROM $BASE`). Ein Stufenname (`AS app`) bleibt erhalten, `--platform` entfällt (es gilt die Plattform des Basis-Images). Ebenso ersetzt wird `FROM $BASE` ohne vorheriges `ARG BASE`. Das ist ein Übergang, keine Dauerlösung: bitte auf `ARG BASE` umstellen.
- **Abgelehnt** werden mehrstufige Dockerfiles (mehr als ein `FROM`), Dateien ohne `FROM` und nicht lesbare Dateien (z. B. `FROM` ohne Image, Binärinhalt). Die Meldung nennt Repo, Grund und die erwartete Form; es wird nichts gebaut, der Job startet nicht (Runner-Log `job:start-failed`, bei der Vorschau `preview:error`).
- Kommentare, Parser-Direktiven (`# syntax=…`, `# escape=…`), Fortsetzungszeilen, Heredocs und kleingeschriebenes `from` werden beim Lesen beachtet; außer der `FROM`-Anweisung bleibt die Datei Zeichen für Zeichen gleich.
- **Tag:** `sf-job-<repo>:<dockerfile-sha12>-<base-id12>`. `<repo>` ist `owner/name` in Kleinbuchstaben mit `-` statt Sonderzeichen (z. B. `budricks-hausverwaltung`), `<dockerfile-sha12>` die ersten 12 Zeichen des Git-Blob-SHA der Datei, `<base-id12>` die ersten 12 Zeichen der Basis-Image-ID (ohne `sha256:`).
- Gibt es den Tag schon, wird nicht neu gebaut. Neu gebaut wird also nur, wenn sich die Dockerfile oder das Basis-Image ändert.
- Zeitlimit für den Bau: 45 Minuten.

## Vorlage

```dockerfile
ARG BASE
FROM $BASE
USER root
RUN apt-get update && apt-get install -y --no-install-recommends php-cli composer && rm -rf /var/lib/apt/lists/*
USER pwuser
```

`ARG BASE` muss **vor** dem `FROM` stehen. Ohne Default-Wert, damit ein Bau ohne Runner sofort auffällt statt still auf ein altes Image zu gehen. Zum lokalen Testen: `docker build --build-arg BASE=software-factory-job:latest .factory`.

## Umstellung eines bestehenden Projekts (Beispiel hausverwaltung)

Das ist ein eigener Schritt von Thomas, die Factory öffnet dafür keinen PR in hausverwaltung.

In `Budricks/hausverwaltung`, Datei `.factory/Dockerfile`:

```diff
-FROM software-factory-job:latest
+ARG BASE
+FROM $BASE
 USER root
 ...
```

Alles nach dem `FROM` bleibt, wie es ist. Committen, auf den Standard-Branch bringen. Ohne die Umstellung baut der Runner die Datei trotzdem (festes `FROM` wird ersetzt, Meldung im Log), sie sollte aber umgestellt werden.

## Rollout-Hinweis

- Der **erste Lauf nach dem Rollout** (neues Basis-Image gebaut und konfiguriert, oder Dockerfile geändert) baut das Projekt-Image neu. Das dauert **bis zu 45 Minuten**, bevor der eigentliche Job beginnt. Im Rollout einplanen, z. B. nicht direkt vor einem dringenden Lauf.
- Merge, Bau des Basis-Images, Config-Änderung und die Umstellung der Projekt-Dockerfile gehören zum Rollout und sind Sache von Thomas.

## Prüfen: läuft das Projekt-Image auf dem aktuellen Basis-Image?

Auf dem Runner-Host:

```bash
# ID des konfigurierten Basis-Images (Name aus "image" in factory.config.json)
docker image inspect software-factory-job:latest --format '{{.Id}}'
# -> sha256:<64 Hex-Zeichen>; die ersten 12 davon merken

# Vorhandene Projekt-Images und ihre Tags
docker image ls 'sf-job-budricks-hausverwaltung'
```

Das Suffix nach dem letzten `-` im Tag (`…:<dockerfile-sha12>-<base-id12>`) muss den ersten 12 Zeichen der Basis-ID entsprechen. Passt es nicht, wurde das Projekt-Image noch nicht auf dem aktuellen Basis-Image gebaut; das passiert beim nächsten Lauf.

Zusätzlich prüfen:

```bash
tag=sf-job-budricks-hausverwaltung:<dockerfile-sha12>-<base-id12>
docker image inspect "$tag" --format '{{.Created}}'
docker history "$tag"
```

In `docker history` müssen die unteren Schichten mit denen von `docker history software-factory-job:latest` übereinstimmen; darüber liegen nur die Schichten aus der Projekt-Dockerfile. Im Runner-Log zeigen `image:building` / `image:built` mit dem Tag, wann gebaut wurde.
