# Projekt-Image: `.factory/Dockerfile` auf dem Basis-Image

Hat ein Projekt eine `.factory/Dockerfile`, baut der Runner daraus ein eigenes Job-Image. Es baut auf dem konfigurierten Basis-Image auf (`image` in `factory.config.json`, Standard `software-factory-job:latest`).

> Stand: Das hier beschriebene Verhalten gilt ab dem Rollout der Änderung zu #52. Davor gebaute Projekt-Images werden nicht weiterverwendet (siehe Rollout-Hinweis).

## So baut der Runner

- Der Runner ermittelt die tatsächliche Image-ID des konfigurierten Basis-Images und gibt ihr vor dem Bau einen eigenen lokalen Tag: `docker tag <Image-ID> sf-base:<base-id12>`. Gebaut wird mit `docker build --build-arg BASE=sf-base:<base-id12>`: `BASE` ist also dieser lokale Tag, festgelegt auf die geprüfte ID, nicht der Name aus der Config. So hängt der Bau an genau dieser ID, nicht an einem Namen, der inzwischen woandershin zeigen kann. (Die rohe ID `sha256:…` direkt als `BASE` nimmt BuildKit nicht zuverlässig an.)
- **Empfohlene Form:** `ARG BASE` und `FROM $BASE` (oder `FROM ${BASE}`, `FROM ${BASE:-…}`). Diese Datei wird unverändert gebaut. `FROM ${BASE:+…}` gilt dagegen als festes Image (bei gesetztem `BASE` nimmt Docker den Ersatzwert) und wird wie unten ersetzt.
- **Ein festes `FROM`** (genau eine Stufe, genau ein `FROM <name>`, z. B. `FROM software-factory-job:latest` oder `FROM node:20`): Der Runner ersetzt es vor dem Bau durch `FROM sf-base:<base-id12>` und schreibt dazu die Meldung `image:from-ersetzt` ins Runner-Log (Repo, alter Name, neue Basis, Hinweis auf `ARG BASE` / `FROM $BASE`). Ein Stufenname (`AS app`) bleibt erhalten, `--platform` entfällt (es gilt die Plattform des Basis-Images). Ebenso ersetzt wird `FROM $BASE` ohne vorheriges `ARG BASE`. Das ist ein Übergang, keine Dauerlösung: bitte auf `ARG BASE` umstellen.
- **Abgelehnt** werden mehrstufige Dockerfiles (mehr als ein `FROM`), Dateien ohne `FROM`, nicht lesbare Dateien (z. B. `FROM` ohne Image, Binärinhalt, kein gültiges UTF-8, Heredoc ohne Ende-Markierung), Dateien über 1 MB (die GitHub-API liefert dann keinen Inhalt) und ein `.factory/Dockerfile`, das keine Datei ist (Ordner, Symlink, Submodul). Geprüft wird bei jedem Lauf, auch wenn das Image schon gebaut ist. Die Meldung nennt Repo, Grund und die erwartete Form; es wird nichts gebaut, der Job startet nicht (bei der Vorschau `preview:error`, siehe unten zur Meldung am Ticket).
- Kommentare, Parser-Direktiven (`# syntax=…`, `# escape=…`, `# check=…`; wie bei Docker nur bis zur ersten anderen Zeile, auch nach Leerraum wie `\v` oder U+00A0 und nach einem BOM am Dateianfang), Fortsetzungszeilen, Heredocs (`<<` in Anführungszeichen zählt nicht) und kleingeschriebenes `from` werden beim Lesen beachtet; außer der `FROM`-Anweisung bleibt die Datei Zeichen für Zeichen gleich.
- Heredocs werden wie bei BuildKit nur am Wortanfang erkannt, optional mit Ziffern davor: `<<EOF`, `<<-EOF`, `<<"EOF"`, `<<'EOF'`, `2<<EOF`. `<<` mitten in einem Wort (etwa `RUN echo $((1<<y))`), in Anführungszeichen oder als `<<<` (Here-String) eröffnet keinen Heredoc. Fortsetzungszeilen werden wie bei BuildKit ohne Trennzeichen angehängt: Steht `<<` am Anfang einer Folgezeile und direkt vor dem `\` der Zeile davor kein Leerzeichen (`RUN echo ok\` / `<<EOF`), entsteht `ok<<EOF`, also kein Heredoc. Fortsetzung ist eine Zeile nur, wenn nach dem `\` höchstens Leerzeichen oder Tabs folgen. Die Ende-Markierung muss wie bei BuildKit genau auf der Zeile stehen (`" EOF"` oder `"EOF "` beenden den Heredoc nicht); bei `<<-` dürfen nur Tabs davor stehen. Wie bei BuildKit zählen dabei alle `\r` am Zeilenende nicht, auch mehrere (`EOF\r\r` beendet den Heredoc `EOF`). Ein `FROM` im Inhalt eines erkannten Heredocs zählt nur dann nicht, wenn jedes `<<` im Dockerfile eindeutig ist: Es steht in einer `RUN`-, `COPY`- oder `ADD`-Anweisung (nicht `ONBUILD`), die Anweisung enthält kein `$`, kein `` ` ``, kein `\`, kein `[` (JSON-Form, dort liest BuildKit keinen Heredoc) und keine Anführungszeichen außer um den Heredoc-Namen, nur druckbares ASCII, und jedes Wort mit `<<` ist ein einfaches Heredoc-Wort (Name aus Buchstaben, Ziffern, `_`; kein Leerraum nach `<<`). Sonst könnte BuildKit dort keinen oder einen anderen Heredoc sehen (z. B. scheitert sein Lexer an `${x` und verwirft dann alle Heredocs der Zeile, `<< A` und `ONBUILD RUN <<A` sind bei ihm Heredocs), und jede weitere `FROM`-Zeile führt zur Ablehnung, auch im Heredoc.
- Sicherung gegen weitere Stufen: Jede weitere Zeile, die (nach beliebigem Leerraum, auch U+0085, groß oder klein geschrieben) mit `FROM` beginnt und nicht in einem erkannten, eindeutigen Heredoc (siehe oben) steht, führt zur Ablehnung als mehrstufig, auch wenn sie nur die Fortsetzung einer anderen Anweisung ist. Das gilt auch für ein über Fortsetzungszeilen geteiltes `FROM` (`FR\` und danach `OM x`): Geprüft wird ab jeder Zeile der Text samt Fortsetzungszeilen, so wie BuildKit ihn läse, wenn dort eine Anweisung beginnt. So endet ein Projekt-Image nie still auf einem anderen als dem Basis-Image.
- **Tag:** `sf-job-<repo>:<dockerfile-sha12>-<base-id12>-b2`. `<repo>` ist `owner/name` in Kleinbuchstaben mit `-` statt Sonderzeichen (z. B. `budricks-hausverwaltung`), `<dockerfile-sha12>` die ersten 12 Zeichen des Git-Blob-SHA der Datei, `<base-id12>` die ersten 12 Zeichen der Basis-Image-ID (ohne `sha256:`). `b2` kennzeichnet das Bauverfahren mit `BASE`: Tags ohne diese Endung stammen vom alten Bau (auf einem beliebigen `FROM`) und werden nie wiederverwendet.
- Gibt es den Tag schon, wird nicht neu gebaut. Neu gebaut wird also nur, wenn sich die Dockerfile, das Basis-Image oder das Bauverfahren ändert.
- **Aufräumen:** Nach einem erfolgreichen Neubau löscht der Runner frühere `sf-job-<repo>:*`-Tags desselben Projekts und nicht mehr genutzte `sf-base:*`-Tags (`docker rmi`); es bleiben alles, was ein laufender Container nutzt, das konfigurierte Standard-Image und das neue Image samt seinem `sf-base:`-Tag. Fehler dabei landen nur im Runner-Log (`image:aufraeumen-fehler`), der Job startet trotzdem; ohne Neubau wird nicht aufgeräumt.
- Fehlt `.factory/Dockerfile` (GitHub meldet 404), läuft der Job auf dem Basis-Image. Jeder andere Fehler beim Lesen (z. B. GitHub nicht erreichbar) lässt den Jobstart mit klarer Meldung scheitern; er wird wie andere Startfehler später erneut versucht.
- Zeitlimit für den Bau: 45 Minuten.

## Ablehnung am Ticket und Neustart

- Eine **dauerhafte Ablehnung** (mehrstufig, kein `FROM`, nicht lesbare `FROM`-Zeile, keine lesbare Textdatei, zu groß, keine Datei) meldet die Factory beim Start eines Laufs **genau einmal** am Ticket: Status `factory:failed` (Label und Board „Fehlgeschlagen“) und ein Kommentar „Projekt-Dockerfile abgelehnt, kein Lauf gestartet“ mit der Ablehnungsmeldung (Marke `failed:<phase>`, wie bei der abgelehnten Anbieterwahl). Im Runner-Log steht `image:rejected`.
- Danach versucht die Factory das Ticket nicht erneut. Es zählt nicht als Fehlstart: Der Platz geht im selben Durchlauf an den nächsten Auftrag, und Improve wird deswegen nicht ausgesetzt.
- **Neu starten:** `.factory/Dockerfile` korrigieren (siehe Vorlage), auf den Standard-Branch bringen und dann am Ticket einen Kommentar mit der eigenen Zeile `factory-retry` schreiben (berechtigte Person). Wie beim normalen Retry-Weg nach `failed` wird das Ticket damit wieder Kandidat und startet in derselben Phase neu. Ist die Datei noch immer ungültig, gibt es wieder genau eine Meldung.
- **Vorübergehende Fehler** beim Lesen der Datei (GitHub 5xx, Zeitlimit, Rate-Limit) ändern am Ticket nichts: Runner-Log `job:start-failed`, der Start wird im nächsten Durchlauf erneut versucht.
- Die Vorschau meldet eine Ablehnung weiterhin nur im Runner-Log (`preview:error`), nicht am Ticket.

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

- Der **erste Lauf nach dem Rollout** baut für **jedes Repo mit `.factory/Dockerfile`** das Projekt-Image neu, auch wenn sich Dockerfile und Basis-Image nicht geändert haben (neue Tag-Endung `-b2`). Ebenso nach jedem neuen Basis-Image oder geänderter Dockerfile. Das dauert **bis zu 45 Minuten**, bevor der eigentliche Job beginnt. Im Rollout einplanen, z. B. nicht direkt vor einem dringenden Lauf.
- Merge, Bau des Basis-Images, Config-Änderung und die Umstellung der Projekt-Dockerfile gehören zum Rollout und sind Sache von Thomas.

## Prüfen: läuft das Projekt-Image auf dem aktuellen Basis-Image?

Auf dem Runner-Host:

```bash
# ID des konfigurierten Basis-Images (Name aus "image" in factory.config.json)
docker image inspect software-factory-job:latest --format '{{.Id}}'
# -> sha256:<64 Hex-Zeichen>; die ersten 12 davon sind <base-id12>

# Vorhandene Projekt-Images und ihre Tags
docker image ls 'sf-job-budricks-hausverwaltung'
```

Der Tag des aktuellen Projekt-Images muss auf `-<base-id12>-b2` enden. Ein Tag ohne `-b2` ist ein altes Image vom Bau ohne `BASE` und zählt nicht, auch wenn die Basis-ID darin passt. Gibt es keinen passenden Tag, wurde noch nicht auf dem aktuellen Basis-Image gebaut; das passiert beim nächsten Lauf.

Zusätzlich prüfen, dass das Image wirklich auf der Basis aufsetzt:

```bash
base=sf-base:<base-id12>
tag=sf-job-budricks-hausverwaltung:<dockerfile-sha12>-<base-id12>-b2
# Der lokale Basis-Tag muss auf genau die geprüfte ID zeigen
docker image inspect "$base" --format '{{.Id}}'
# Die Schichten der Basis müssen die untersten Schichten des Projekt-Images sein
docker image inspect "$base" --format '{{json .RootFS.Layers}}'
docker image inspect "$tag" --format '{{json .RootFS.Layers}}'
docker history "$tag"
```

Die Liste `RootFS.Layers` des Projekt-Images muss mit der vollständigen Liste von `sf-base:<base-id12>` beginnen; darüber liegen nur die Schichten aus der Projekt-Dockerfile (in `docker history` oben). Im Runner-Log zeigen `image:building` / `image:built` mit dem Tag, wann gebaut wurde.
