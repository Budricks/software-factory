# Wiederholbarer S-9-Prüfplatz für #26 / Draft-PR #29

**Vorbereitet, nicht bereitgestellt.** Der reguläre Factory-Worker ist kein Prüfhost. Die Skripttests in `scripts/s9-pruefplatz.test.ts` benutzen ein lokales Git-Fixture und eine gefälschte Docker-CLI. Selbst ein vollständig grüner Nachbau belegt weder den Image-Build noch die UID-/Prozessgrenze. S-9 bleibt bis zum echten, unabhängig geprüften Beleg offen.

## Was die gesonderte Betreiberfreigabe benennen muss

- **Rechner und Verantwortlicher:** eine konkret benannte, ausschließlich hierfür vorgesehene, wegwerfbare Linux/amd64-VM bzw. ein gleichwertig getrennter lokaler Factory-Executor. Nicht der Produktionshost, kein regulärer Worker und keine Docker-Desktop-Annahme. Ein Docker-fähiger Rechner allein ist keine Bereitstellung. Der Betreiber führt den einmaligen Factory-Prüfjob dort manuell aus; es wird kein Runner, Dienst, Cronjob oder Startlabel eingerichtet.
- **Umgebung:** GNU Bash, GNU Coreutils (`timeout`, `head`, `realpath`, `sha256sum` usw.), GNU grep/tar, Git, lokaler Docker Engine mit BuildKit (`docker`-Treiber, kein externer Builder) und CLI/Buildx, funktionierendem `linux/amd64`-Testbetrieb und lokalem Unix-Socket `/var/run/docker.sock`. Die Docker-Ausführungsidentität bleibt in diesem getrennten Executor. Kein Socket und keine Hostrechte für reguläre Worker oder Testcontainer. Kein Zugriff auf Produktionsdateien, geteilte Verzeichnisse, Agent-Sockets, Registrierungsdaten oder Cloud-/Modellzugänge. Ein privater Arbeitsbereich, begrenzter VM-Datenträger und ein Weg, die gesamte VM bei einem Hänger zu verwerfen, gehören zur Freigabe. Keine GPU-Geräte.
- **Quelle:** auf einem dafür vorgesehenen Kontrollrechner den Zustand mit `gh api repos/Budricks/software-factory/pulls/29 --jq '{draft,state,head:.head.sha,ref:.head.ref,repo:.head.repo.full_name,auto_merge}'` prüfen. Erwartet: `draft=true`, `state=open`, `ref=factory/26`, `repo=Budricks/software-factory`, `auto_merge=null`. Vollständige Head-SHA und Paketfreigabe schriftlich festhalten. Die Git-Objekte dieses Stands vorab in einem lokalen Repo auf dem Executor ablegen. Verschiebt sich der GitHub-Head, Paket und Gegenlesen an den neuen Stand binden; nichts gegen einen beweglichen Branch/Tag starten.
- **Offline-Build:** vorab das Basisimage des `FROM` aus `image/Dockerfile` (amd64, freigegebene lokale Image-ID/Digest) und die passende BuildKit-Cache-Kette für die netzabhängigen `RUN`-Schritte des exakten Archivs lokal bereitstellen. Dazu zählen apt einschließlich GitHub-CLI, npm/Playwright, Claude-Code- und uv-Installer und die im Dockerfile gepinnten Skills. Die Kette kann als vorab validierter, freigegebener lokaler Builder-/VM-Snapshot bereitgestellt werden. Ein Basisimage allein oder ein mit `docker load` geladenes fertiges Job-Image ersetzt den Builder-Cache nicht. Die Freigabe dokumentiert Herkunft, Plattform, Basis-Digest, Builder-Version/Cache-Snapshot und wer sie geprüft hat. Cache nur aus vertrauenswürdiger Quelle; ein OCI-Revisionslabel ist kein Nachweis reproduzierbarer externer Abhängigkeiten.
- **Netz und Budget:** während Build und Test ist auch der Executor samt Docker-Daemon nach außen gesperrt (keine Registry/Indirektzugänge); `--network=none` beim Build beschränkt nur `RUN`, nicht alle Daemon-Zugriffe. Der Testcontainer hat nur sein internes Loopback (`--network none`) und `--pull=never`. Fehlt etwas für den Offline-Build, abbrechen, nicht Pull/Netz freischalten und nicht automatisch erneut starten. Keine neuen Zugangsdaten, kein Budgetwechsel; Restbudget ist nicht belegt. Die Betreiberfreigabe benennt Quell-SHA, Executor, vorhandene Ressourcen und unveränderte Grenzen. Keine Runpod-, GPU- oder Speicherbuchung.

## Einmalige manuelle Aktivierung (erst nach Freigabe)

**Auf genau dem in der Freigabe benannten getrennten Linux-Executor**, nicht in der Steuerung oder im üblichen Worker. Beispielpfade unter dem vorher bereitgestellten privaten Verzeichnis `/srv/s9`. Die Platzhalter-SHA durch den oben festgehaltenen vollständigen PR-Head ersetzen; der Ausgabeordner darf noch nicht existieren.

```bash
set -euo pipefail
umask 077
sha='<freigegebene vollständige PR-Head-SHA>'
[[ $sha =~ ^[0-9a-f]{40}$ ]]
repo=/srv/s9/software-factory.git
launcher=$(mktemp /srv/s9/launcher.XXXXXXXX)
trap 'rm -f -- "$launcher"' EXIT
/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C \
  git --no-replace-objects -C "$repo" show "$sha:scripts/s9-pruefplatz.sh" >"$launcher"
/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C \
  bash "$launcher" "$repo" "$sha" "/srv/s9/beleg-$sha"
```

Der Job vergleicht den Launcher mit dem Git-Archiv derselben SHA, baut aus dem privaten Archiv mit `image/Dockerfile` und belegt die vollständige lokale Image-ID, Plattform und `org.opencontainers.image.revision`. Es läuft ausschließlich `image/zugangstrennung-pruefen.sh` aus demselben Archiv gegen diese ID. Der Test nutzt synthetische Marker und bestehende Job-Capabilities, ohne echte Credentials, Mounts, externe Testnetze oder Pull. Build und Test haben 15 bzw. 5 Minuten Client-Zeitlimit (plus 5 Sekunden Abbruchfrist pro Befehl); Docker-Verwaltungsbefehle je 20 Sekunden (plus 5 Sekunden). Die Ausgaben werden zusammengeführt und bis 8 MiB je Datei vollständig erhalten; Erreichen der Build-/TAP-Grenze ist kein erfolgreicher Beleg. Der Job fordert genau 13 bestandene TAP-Tests, keine Fehler/Abbrüche/Skips/TODOs und die beiden expliziten Root-Erfolge aus dem vorhandenen Testlauf.

## Beleg, Rückweg und Abnahme

- Für die unabhängige Abnahme übergeben: Betreiberfreigabe mit GitHub-Snapshot und Executor-/Cache-Identität, `status.txt` (Commit, SHA-256 des Archivs, Image-ID, Revision, Stufe und Exitcodes), `build.log`, `image.txt`, `test.tap` sowie die Vorprüfungs-, Inspect- und Bereinigungslogs. Kein Erfolgsbeleg bei Teilprotokoll, fehlendem Status, überschrittener Grenze, Timeout oder fehlerhafter Bereinigung. Auch `result=test-complete` ist noch keine unabhängige Abnahme.
- Normaler Rückweg: `--rm` räumt den Testcontainer weg. Der Job sucht bei Ende ausschließlich nach seinem Containerlabel und entfernt ggf. die gefundene volle Container-ID; er entfernt nur seinen temporären Image-Tag und das eigene Arbeitsverzeichnis, nicht andere Images, Build-Caches, Container oder Volumes. Die Belege bleiben erhalten. Kein allgemeines Prune.
- Bei Kill/Daemon-Ausfall sind Traps, Client-Timeouts und Docker-Abbruch keine Garantie, dass serverseitige Ressourcen bereits weg sind. Keine Wiederholung. Nach Sicherung der vorhandenen Belege die freigegebene wegwerfbare VM verwerfen/zum Ausgangssnapshot zurücksetzen; dabei nichts an Produktion, gemeinsam genutztem Docker oder der Factory ändern. Vor einem etwaigen späteren Lauf erneut konkret freigeben.
- **Gegenlesen der Vorbereitung:** getrennte Factory-Abnahme prüft auf dem gepushten SHA Archiv-/Imagebindung, Nachbaubelege, Abbruch-/Bereinigungspfad, Aktivierungsanleitung und Draft-Status. Sie startet dabei weder Docker noch den Root-Test im UID-1001-Worker und lässt S-9 ausdrücklich offen; der fehlende Nachweis ist kein beobachtetes Leck. Nach echtem Betreiberbeleg folgt genau eine unabhängige Factory-Abnahme von S-9 und Draft-Status am selben Head; passende übrige Befunde wiederverwenden. Kein Ready-for-review, Auto-Merge, Merge oder Produktivwechsel.
