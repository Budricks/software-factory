# Wiederholbarer S-9-Prüfplatz für #26 / Draft-PR #29

**Vorbereitet, nicht bereitgestellt.** Für die gemeldete Lage auf dem Mac Studio gilt zusätzlich die [konkrete Freigabevorlage](s9-freigabe-mac-studio.md): Mit den bislang gemeldeten Ressourcen nicht starten. Der reguläre Factory-Worker ist kein Prüfhost. Die Skripttests in `scripts/s9-pruefplatz.test.ts` benutzen ein lokales Git-Fixture und eine gefälschte Docker-CLI. Selbst ein vollständig grüner Nachbau belegt weder den Image-Build noch die UID-/Prozessgrenze. S-9 bleibt bis zum echten, unabhängig geprüften Beleg offen.

## Was die gesonderte Betreiberfreigabe benennen muss

- **Rechner und Verantwortlicher:** eine konkret benannte, ausschließlich hierfür vorgesehene, wegwerfbare Linux/amd64-VM bzw. ein gleichwertig getrennter lokaler Factory-Executor. Nicht der Produktionshost, kein regulärer Worker und keine Docker-Desktop-Annahme. Ein Docker-fähiger Rechner allein ist keine Bereitstellung. Der Betreiber führt den einmaligen Factory-Prüfjob dort manuell aus; es wird kein Runner, Dienst, Cronjob oder Startlabel eingerichtet.
- **Umgebung:** GNU Bash, GNU Coreutils (`timeout`, `head`, `realpath`, `sha256sum` usw.), GNU grep/tar, `awk`, Git, lokaler Docker Engine mit BuildKit (`docker`-Treiber, kein externer Builder) und CLI/Buildx, funktionierendem `linux/amd64`-Testbetrieb und lokalem Unix-Socket `/var/run/docker.sock`. Die Docker-Ausführungsidentität bleibt in diesem getrennten Executor. Kein Socket und keine Hostrechte für reguläre Worker oder Testcontainer. Kein Zugriff auf Produktionsdateien, geteilte Verzeichnisse, Agent-Sockets, Registrierungsdaten oder Cloud-/Modellzugänge. Ein privater Arbeitsbereich, begrenzter VM-Datenträger und ein Weg, die gesamte VM bei einem Hänger zu verwerfen, gehören zur Freigabe. Keine GPU-Geräte.
- **Quelle:** auf einem dafür vorgesehenen Kontrollrechner den Zustand mit `gh api repos/Budricks/software-factory/pulls/29 --jq '{draft,state,head:.head.sha,ref:.head.ref,repo:.head.repo.full_name,auto_merge}'` prüfen. Erwartet: `draft=true`, `state=open`, `ref=factory/26`, `repo=Budricks/software-factory`, `auto_merge=null`. Vollständige Head-SHA und Paketfreigabe schriftlich festhalten. Die Git-Objekte dieses Stands vorab in einem lokalen Repo auf dem Executor ablegen. Verschiebt sich der GitHub-Head, Paket und Gegenlesen an den neuen Stand binden; nichts gegen einen beweglichen Branch/Tag starten.
- **Offline-Build:** separates Vorwärmen und eine reine Buildvalidierung wie unten beschrieben einplanen. Die Freigabe dokumentiert Herkunft, Plattform, Basis-Digest und lokale Basis-ID, Docker-Engine-/Buildx-/Builder-Version, Archiv-Hash, Cache-Snapshot und wer diese geprüft hat. Cache nur aus vertrauenswürdiger Quelle; ein OCI-Revisionslabel ist kein Nachweis reproduzierbarer externer Abhängigkeiten.
- **Netz und Budget:** der Prüfexecutor bleibt während Build und Test extern isoliert, einschließlich Docker-Daemon und BuildKit. Die Sperre liegt außerhalb des Gasts: alle virtuellen NICs vor dem ersten Boot des Prüfexecutors getrennt, keine freigegebenen Hostverzeichnisse, keine durchgereichten Host-Sockets, kein Host-Proxy oder anderer Ausleitungskanal. Der Betreiber prüft diese Konfiguration am Hypervisor und hält sie im Freigabepaket fest. Eine Docker-Netzoption allein sperrt den Daemon nicht. Der Testcontainer hat unverändert nur sein internes Loopback (`--network none`) und `--pull=never`. Fehlt etwas für den Offline-Build, abbrechen, nicht Pull/Netz freischalten und nicht automatisch erneut starten. Keine neuen Zugangsdaten, kein Budgetwechsel; Restbudget ist nicht belegt. Keine Runpod-, GPU- oder Speicherbuchung.

## Cache bereitstellen und ohne UID-Test validieren (erst nach gesonderter Freigabe)

1. **Vorbereitung auf einer eigenen, wegwerfbaren Linux/amd64-Staging-VM**, nicht auf dem Offline-Prüfexecutor oder im regulären Worker. Gesondert freigeben: benannte Staging-VM, freigegebene SHA, Basis-Manifest-Digest für amd64 und öffentliche Abhängigkeitsquellen des unveränderten Dockerfiles (Basis-MCR, Ubuntu/apt und GitHub CLI, npm/Playwright, Claude-Code- und uv-Installer mitsamt ihren Downloadquellen, gepinnter Skills-Commit). Nur dort ist der Zugang zu diesen Quellen für den Build erlaubt, ohne Registry-Login, andere Zugangsdaten, Produktionsnetz oder gemountete Produktionsdaten. Docker mit lokalem Standard-Builder (`docker`-Treiber, Images und BuildKit-Cache auf den VM-Datenträgern, kein entfernter Builder). Die Staging-VM führt **keinen** S-9-Aufruf und keinen Lauf des Job-Images aus.
2. **Cache für exakt denselben Build vorwärmen.** Auf dieser Staging-VM als dieselbe lokale Identität, die später im Klon läuft, im privaten `/srv/s9` mit lokal abgelegten Git-Objekten ausführen. SHA und Basis-Digest aus der Freigabe einsetzen:

   ```bash
   set -euo pipefail
   umask 077
   sha='<freigegebene vollständige PR-Head-SHA>'
   digest='sha256:<freigegebener amd64-Manifest-Digest>'
   [[ $sha =~ ^[0-9a-f]{40}$ && $digest =~ ^sha256:[0-9a-f]{64}$ ]]
   repo=/srv/s9/software-factory.git
   base=mcr.microsoft.com/playwright:v1.65.0-noble  # FROM im freigegebenen Archiv abgleichen
   ref="${base%:*}@$digest"
   tmp=$(mktemp -d /srv/s9/cache-seed.XXXXXXXX)
   trap 'rm -rf -- "$tmp"' EXIT
   mkdir "$tmp/src" "$tmp/home" "$tmp/config"
   d=(env -i PATH=/usr/bin:/bin LC_ALL=C HOME="$tmp/home" DOCKER_CONFIG="$tmp/config"
      DOCKER_HOST=unix:///var/run/docker.sock DOCKER_BUILDKIT=1 docker)
   git --no-replace-objects -C "$repo" archive --format=tar "$sha" >"$tmp/source.tar"
   sha256sum <"$tmp/source.tar"
   tar -xf "$tmp/source.tar" -C "$tmp/src"
   grep -Fx "FROM $base" "$tmp/src/image/Dockerfile"
   timeout --kill-after=5s 15m "${d[@]}" pull --platform=linux/amd64 "$ref"
   "${d[@]}" tag "$ref" "$base"
   "${d[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{json .RepoDigests}}' "$base"
   timeout --kill-after=5s 15m "${d[@]}" build --pull=false --network=default --platform=linux/amd64 --progress=plain \
     --label "org.opencontainers.image.revision=$sha" --tag "s9-cache-seed:$sha" \
     -f "$tmp/src/image/Dockerfile" "$tmp/src" 2>&1 | head -c 8388608 >"/srv/s9/cache-seed-$sha.log"
   [[ $(wc -c <"/srv/s9/cache-seed-$sha.log") -lt 8388608 ]]
   ```

   Archiv-Hash, Basis-Inspect und Buildlog sichern; die tatsächlich vom Builder aufgelöste amd64-Basis mit der Freigabe abgleichen. Bei Abweichung oder nicht nachweisbarer Basis keinen Snapshot freigeben. Beide Builds verwenden absichtlich `--network=default`, dieselbe Plattform, denselben lokalen Builder-Stand und dasselbe Git-Archiv. `--network=none` würde die Exec-Cache-Schlüssel ändern. Die Standardeinstellung des Build-Netzes ist **keine** Erlaubnis für externen Zugriff vom Prüfexecutor; dort erzwingt der Hypervisor die Sperre auch bei Cache-Miss.
3. **Vollständigen ausgeschalteten VM-Snapshot klonen.** Die Staging-VM sauber herunterfahren. Die Datenträger mit Docker-/Containerd-Image-Store, BuildKit-Cache und lokaler Git-Quelle gemeinsam snapshotten; kein `docker save`/`load` als Cache-Transfer und kein Prune. Den benannten Offline-Prüfexecutor aus diesem Snapshot mit bereits getrennten NICs starten; Staging abschalten. Die Kopie unverändert halten (kein Engine-/Builder-Wechsel, keine Cache-Bereinigung). Den Cold-Boot-Klon später auch für den Prüflauf verwenden oder aus genau diesem freigegebenen Snapshot wiederherstellen.
4. **Offline-Validierung als eigene Freigabestufe:** Auf dem Offline-Prüfexecutor nach bestätigter Netzsperre den unten gezeigten Launcher-Aufruf mit Ausgabeordner `"/srv/s9/build-validierung-$sha"` und `--build-only` anstelle von `--validated-build <Stufe-1-status.txt>` ausführen. Er baut und inspiziert, räumt seinen Tag auf und ruft weder `docker run` noch `image/zugangstrennung-pruefen.sh` auf. Nur `result=build-only-complete`, `test_exit=not-run`, intakte Logs und die erwarteten Cache-Hits aller netzabhängigen Schritte (im Klartext-Buildlog `CACHED`) belegen eine nutzbare Kette. Den Archiv-Hash mit dem Vorwärmbeleg vergleichen und `status.txt`, `build.log`, `image.txt` sowie die bestätigte VM-/Cache-Identität zur Aktivierungsfreigabe hinzufügen. Ein Buildfehler, fehlender Cache-Hit oder eine Zuordnungsabweichung stoppt hier; keine Netzöffnung, kein Root-Test und kein automatischer Neustart.

## Einmalige manuelle Aktivierung (erst nach Freigabe)

**Erst nach erfolgreicher Offline-Buildvalidierung und ausdrücklicher Freigabe des Root-Tests.** Auf genau dem benannten, weiterhin extern isolierten Linux-Executor, nicht in der Steuerung oder im üblichen Worker. Beispielpfade unter dem vorher bereitgestellten privaten Verzeichnis `/srv/s9`. Die Platzhalter-SHA durch den oben festgehaltenen vollständigen PR-Head ersetzen; der Ausgabeordner darf noch nicht existieren.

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
  bash "$launcher" "$repo" "$sha" "/srv/s9/beleg-$sha" \
    --validated-build "/srv/s9/build-validierung-$sha/status.txt"
```

Der Job vergleicht den Launcher mit dem Git-Archiv derselben SHA und verlangt das unveränderte, vom Betreiber geprüfte `status.txt` von Stufe 1 mit passendem Commit und Archiv-Hash, erfolgreichem Build und Cleanup, `test_exit=not-run` und genau einer vollständigen Image-ID. Bei fehlendem oder ungültigem Beleg stoppt er vor Docker (`stage=freigabebindung`). Der Job baut aus dem privaten Archiv mit `image/Dockerfile`, prüft Plattform und `org.opencontainers.image.revision` und vergleicht die volle lokale Image-ID mit der aus Stufe 1 **vor** dem Test. Bei Abweichung stoppt er ohne Test (`stage=imagebindung`, `test_exit=not-run`); `image` und `expected_image` im Status belegen den Unterschied. Es läuft ausschließlich `image/zugangstrennung-pruefen.sh` aus demselben Archiv gegen diese ID. Der Test nutzt synthetische Marker und bestehende Job-Capabilities, ohne echte Credentials, Mounts, externe Testnetze oder Pull. Build und Test haben 15 bzw. 5 Minuten Client-Zeitlimit (plus 5 Sekunden Abbruchfrist pro Befehl); Docker-Verwaltungsbefehle je 20 Sekunden (plus 5 Sekunden). Die Ausgaben werden zusammengeführt und bis 8 MiB je Datei vollständig erhalten; Erreichen der Build-/TAP-Grenze ist kein erfolgreicher Beleg. Der Job fordert genau 13 bestandene TAP-Tests, keine Fehler/Abbrüche/Skips/TODOs und die beiden expliziten Root-Erfolge aus dem vorhandenen Testlauf.

## Beleg, Rückweg und Abnahme

- Für die unabhängige Abnahme übergeben: Betreiberfreigabe mit GitHub-Snapshot und Executor-/Cache-Identität, `status.txt` (Commit, SHA-256 des Archivs, Image-ID, Revision, Stufe und Exitcodes), `build.log`, `image.txt`, `test.tap` sowie die Vorprüfungs-, Inspect- und Bereinigungslogs. Kein Erfolgsbeleg bei Teilprotokoll, fehlendem Status, überschrittener Grenze, Timeout oder fehlerhafter Bereinigung. Auch `result=test-complete` ist noch keine unabhängige Abnahme.
- Normaler Rückweg: `--rm` räumt den Testcontainer weg. Der Job sucht bei Ende ausschließlich nach seinem Containerlabel und entfernt ggf. die gefundene volle Container-ID; er entfernt nur seinen temporären Image-Tag und das eigene Arbeitsverzeichnis, nicht andere Images, Build-Caches, Container oder Volumes. Die Belege bleiben erhalten. Kein allgemeines Prune.
- Bei Kill/Daemon-Ausfall sind Traps, Client-Timeouts und Docker-Abbruch keine Garantie, dass serverseitige Ressourcen bereits weg sind. Keine Wiederholung. Nach Sicherung der vorhandenen Belege die freigegebene wegwerfbare VM verwerfen/zum Ausgangssnapshot zurücksetzen; dabei nichts an Produktion, gemeinsam genutztem Docker oder der Factory ändern. Vor einem etwaigen späteren Lauf erneut konkret freigeben.
- **Gegenlesen der Vorbereitung:** getrennte Factory-Abnahme prüft auf dem gepushten SHA Archiv-/Imagebindung, Nachbaubelege, Abbruch-/Bereinigungspfad, Aktivierungsanleitung und Draft-Status. Sie startet dabei weder Docker noch den Root-Test im UID-1001-Worker und lässt S-9 ausdrücklich offen; der fehlende Nachweis ist kein beobachtetes Leck. Nach echtem Betreiberbeleg folgt genau eine unabhängige Factory-Abnahme von S-9 und Draft-Status am selben Head; passende übrige Befunde wiederverwenden. Kein Ready-for-review, Auto-Merge, Merge oder Produktivwechsel.
