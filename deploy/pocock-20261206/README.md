# Factory-Pocock-20261206-R1 — konkrete Übernahme und Rückweg

Status: R1 am 06.12.2026 ausdrücklich freigegeben, noch nicht umgestellt. Thomas wählte: „Freigeben: Diesen geprüften Stand anschließend Schritt für Schritt übernehmen.“ Freigabe bindet unverändert den unten genannten Stand und das Manifest. Vor der Ausführung laufen noch Entscheidungs-Eingang #155 und Factory #25; deren regulärer Abschluss und Auswertung werden abgewartet. Auftrag Thomas am 06.12.2026: „Dann bereite jetzt bitte die produktive Übernahme mit Rückweg vor. Umstellen erst, wenn ich den konkreten Stand freigegeben habe.“

## Freigabegegenstand

| Bestandteil | Bisher | Vorbereiteter Zielstand |
|---|---|---|
| Studio-Quellcheckout | `4c3765b0ccf15bd5cba7bba4639b8ddf93852920` | `321f8a0dbc89e4f7a73e6acf0069ad78d7d43e25` (detached, kein Merge) |
| Standard-Jobimage | `sha256:c71e486848094ae84a4c5584003d568bf3b757f757b4841e35bf9e2df6ae6052` | `sha256:03f0706ab5a3ad4f8c4fba45d6f779e5a7951ce6fe46d309d6006acfd6d3dda2` |
| Pocock-Skills | `d65391149dbb5fe76478e76fa8d5122b2aa5a70e` | `f72828b1963140a33111a18bb3c4c64ebac305bc` |
| Hausverwaltungs-Ableitung | bisheriger eigener Build auf beweglichem `latest` | `sha256:5d9584d30178687ab8041e85958d1c5df5e68e7e869cf90785f79a594432e8de` |

Die Ziel-SHA enthält die neue feste Basisbindung für projektspezifische Images. Dieser zusätzliche Fix wurde während der Rollout-Vorbereitung nötig: Der alte Runner änderte bei `config.image` nur seinen Cache-Schlüssel, nicht die `FROM`-Basis der Hausverwaltung. Jetzt wird genau eine einfache Standard-FROM-Zeile auf einen lokalen Tag der vollständigen konfigurierten Image-ID gebunden. Ein neuer Rezept-Hash schließt falsch gebaute Alt-Caches aus. Technische Abfragefehler führen zum Abbruch; nur HTTP404 fällt auf das Standardimage zurück. GitHub404 kann auch ein unsichtbares Repo bedeuten; die Erreichbarkeit aller vier konkreten Repos wurde deshalb zusätzlich positiv geprüft.

Umfang: Entscheidungs-Eingang, Hausverwaltung, Software Factory und Swanity Stays. Nur die Hausverwaltung besitzt ein eigenes `.factory/Dockerfile` (Blob `f2eb4f4051b8a7c2336188c80e72e8175a1c0e08`). Ihr vorbereiteter Cachetag steht in `manifest.json`. Vor einer späteren Ausführung werden Repo-Erreichbarkeit und dieser Blob erneut lesend geprüft. Abweichung → neue Vorbereitung, keine automatische Übernahme.

Der Quellcheckout wird mitgeführt, damit der Wochencheck den neuen Pocock-Quellpin erkennt. Ein Quellpin ist weiterhin kein Installationsnachweis; dafür gelten die Image-IDs. Keine Änderung von Modellen, Zugängen, Repo-Liste, Parallelität, Zeitplänen oder Auftragsdaten. Kein Push auf main, kein PR-Merge, kein Paket-Neubau während der Umstellung. Der Entwurfs-PR kann weitere reine Dokumentationscommits enthalten; freigegeben wird ausschließlich die oben genannte Ziel-SHA.

## Bereitgestellte Dateien und Prüfsummen

Auf dem **Mac Studio**, getrennt vom Betriebscheckout:
`/Users/thomasswiderski/software-factory-releases/pocock-20261206/`

| Datei | SHA-256 |
|---|---|
| `manifest.json` | `08dc5dcba82bba81f78f8cfc977cb31478bb0c8ce4698dfe9ba67612921fe1fd` |
| `switch.py` | `f6cff11f3a8bb3561cd9ded99904fb2cd9f4c3b19a27f5f67f4c421b6e9729cf` |
| `source.bundle` | `e3ad7ea85c4d7c7e05a3b189e42950999eb6145115fec55e737d0e94b087e85c` |
| `rollback-image.tar.gz` | `9efb400a44a55a2c756f13a03a28866c01e0ec5e0d384da694cdc0b79933d885` |

Die ersten drei Dateien wurden nach Übertragung zurückgehasht. Das Git-Bundle enthält die vollständige Historie mit Ziel-SHA und vorherigem Stand und wurde mit `git bundle verify` geprüft. Image-Sicherung: 1.204.652.480 Bytes, Archiv lesbar; kein Wiederherstellen in der laufenden Installation ausgeführt. Beide Image-IDs bleiben außerdem im Docker-Daemon erhalten. Kein `docker prune` vor Abschluss/Entscheidung über die Rückwegfrist.

## Prüfbelege und Grenzen

- Basis-Betriebsimage: komplette Docker-Config identisch mit dem bisherigen Betriebsimage, einschließlich Entrypoint, Cmd, User, Umgebung und Arbeitsverzeichnis. Alle Dateilayer identisch mit dem geprüften Testimage, plus eine leere Schicht durch WORKDIR. Tatsächlicher Standardstart ohne Auftrag bricht am erwarteten fehlenden REPO ab; es wurde kein echter Auftrag gestartet.
- Neue Runner-Fassung `ccb2d87`: im Basisimage **238 Tests, 237 bestanden, 1 Root-Test planmäßig übersprungen**; in der Hausverwaltungs-Ableitung ebenfalls **238/237/1**. Die späteren Ziel-Commits ergänzen ausschließlich den manuellen Helfer.
- Zugangstrennung: **7/7** gesonderte Root-Tests, ohne Überspringen. Manueller Helfer: **12/12** Fixturetests einschließlich Abbruch vor Änderungen, Fremdänderungsschutz, atomarem Config-Wechsel und Rückweg nach unterbrochenem Checkout.
- Hausverwaltung: Node `v22.23.5`, cryptography `41.0.7`, PostgreSQL `16.15`, Nutzer-UID1001 identisch mit dem vorherigen Hausverwaltungsimage; synthetischer Kryptografie-Rundlauf erfolgreich. Keine vollständige fachliche HV-App-Abnahme behauptet.
- Echter Codex-Skillpilot mit unabhängigen Prüfern und Blindprobe: siehe [Updatebericht](../../docs/upstream-update.md). Kein Claude-/kompletter Factory-Modelllauf.
- [Messung des Betriebsstands](../../docs/evidence/2026-12-06-upstream/rollout/observed.json), [Basis-Regression](../../docs/evidence/2026-12-06-upstream/rollout/base-regression.txt), [HV-Regression](../../docs/evidence/2026-12-06-upstream/rollout/hv-regression.txt), [HV-Zugangstrennung](../../docs/evidence/2026-12-06-upstream/rollout/hv-root-tests.txt).

## Ablauf nach ausdrücklicher Freigabe — Mac Studio

Thomas führt die sudo-Schritte selbst aus. Die vorbereitende Codex-Sitzung hat keinen nachgewiesenen harten Produktionsschutz; außerdem verlangt `sudo -n` hier ein Passwort. Der Helfer startet oder stoppt keinen Dienst. Diese Anleitung ist keine Ausführungserlaubnis.

1. Paketprüfsummen, oben genannte Repo-Stände, aktuelle Quell-SHA, Config und Images erneut kontrollieren. Aufträge normal beenden und auswerten lassen. **Keine** laufenden oder noch nicht ausgewerteten Container mit Label `software-factory=1` oder `sf.improve=1`. Nicht killen, keine Labels oder Statusdateien als Abkürzung ändern. Die beobachtete Messung zeigte noch `entscheidungs-eingang#155`; daraus keine aktuelle Leerlaufbehauptung ableiten.
2. **Thomas, Mac-Studio-Terminal**, nach Leerlauf und Freigabe:
   ```bash
   sudo /bin/launchctl bootout system/de.rt-holding.software-factory
   ```
   Danach Dienst und Runnerprozess als beendet nachweisen, Containerliste erneut prüfen. Ist zwischen Leerlaufmessung und Stopp ein Auftrag entstanden: noch nichts umstellen, alten Dienst wieder laden und regulär auslaufen lassen. Ein gescheiterter `bootout` ist kein Stillstandsnachweis.
3. **Mac-Studio-Terminal**, geprüfte Quellen aus dem lokalen Bundle importieren; kein Checkout und kein Netzabruf in diesem Schritt. `.git`, `objects` und `FETCH_HEAD` wurden als Eigentum von `thomasswiderski:staff` mit Schreibrecht für den Eigentümer bestätigt; sudo ist hierfür nicht nötig:
   ```bash
   git -C /Users/thomasswiderski/software-factory fetch --no-tags /Users/thomasswiderski/software-factory-releases/pocock-20261206/source.bundle refs/heads/codex/factory-upstream-maintenance
   ```
4. **Thomas, Mac-Studio-Terminal**, nach erneuter Prüfsummenprüfung:
   ```bash
   sudo /usr/bin/python3 /Users/thomasswiderski/software-factory-releases/pocock-20261206/switch.py --apply --manifest /Users/thomasswiderski/software-factory-releases/pocock-20261206/manifest.json --approved-manifest-sha256 08dc5dcba82bba81f78f8cfc977cb31478bb0c8ce4698dfe9ba67612921fe1fd
   ```
   Der Helfer prüft Stillstand, Quellstände, Hooks/Git-Operationen, Arbeitsbaum, Images und Config. Er wechselt nur den Checkout und `config.image`, erhält Eigentümer/0600 und liest zurück. Fremde Konfigurationsänderungen sperren die Ausführung. Der feste Docker-Socket verhindert einen unbelegten Kontextwechsel unter sudo. Bei Fehler: gestoppt lassen und Befund prüfen; kein blinder Neustart. Der Root-Betriebsweg konnte ohne Thomas' Passwort nicht live geprüft werden; der Helfer muss unter sudo dieselben Vorbedingungen positiv bestätigen.
5. **Thomas, Mac-Studio-Terminal**, erst nach erfolgreichem Rücklesen:
   ```bash
   sudo /bin/launchctl bootstrap system /Library/LaunchDaemons/de.rt-holding.software-factory.plist
   ```
   **Wirkung der Freigabe:** Wartende normale Aufträge und fällige Verbesserungsläufe dürfen jetzt mit dem neuen Stand starten. Ein Neustart ist kein wirkungsloser Test.
6. Koordination prüft lesend: Dienst und Runnerprozess aktiv, `runner:started`, Ziel-SHA, Config-Image, unveränderte übrige Config, keine neuen Start-/Config-/Imagefehler über mindestens zwei Pollzyklen. Bei nächstem regulären Auftrag tatsächliche Container-Image-ID prüfen; für HV den neuen Cachetag und seine ID. Ist kein Auftrag fällig, bleibt der erste reale Auftragsnachweis ausdrücklich offen; keinen beliebigen Testauftrag in Produktion erzeugen. Danach erst Betriebsstand als umgestellt dokumentieren.

## Rückweg — Mac Studio

Auslöser: Start-/Image-/Workflowfehler durch dieses Paket, unerwartete Jobabbrüche oder ausdrücklicher Rückkehrwunsch. Bereits entstandene fachliche/externe Ergebnisse sind einzeln zu prüfen; der Rückweg macht sie nicht rückgängig.

1. Keine neuen Änderungen beginnen. Laufende neue Aufträge nach Lage regulär abschließen lassen; ist deren Abbruch nötig, Entscheidung Thomas einholen. Danach Dienst wie oben stoppen, Prozess- und Containerstillstand nachweisen. Der Helfer blockiert auch bei beendeten, noch nicht ausgewerteten Jobcontainern. Keine State-Datei löschen, um den Riegel zu umgehen.
2. Falls das Altimage nicht mehr vorhanden ist: vor dem Wechsel Archivhash prüfen und ausschließlich die gesicherte Image-Datei mit `/opt/homebrew/bin/docker --host unix:///Users/thomasswiderski/.colima/factory/docker.sock image load -i /Users/thomasswiderski/software-factory-releases/pocock-20261206/rollback-image.tar.gz` laden. Danach alte vollständige Image-ID bestätigen. Der Helfer baut/lädt nichts automatisch.
3. **Thomas, Mac-Studio-Terminal**:
   ```bash
   sudo /usr/bin/python3 /Users/thomasswiderski/software-factory-releases/pocock-20261206/switch.py --rollback --manifest /Users/thomasswiderski/software-factory-releases/pocock-20261206/manifest.json --approved-manifest-sha256 08dc5dcba82bba81f78f8cfc977cb31478bb0c8ce4698dfe9ba67612921fe1fd
   ```
   Rücklesen muss alten Quellcommit und altes `config.image` ergeben. Fehlende neue Images blockieren den Rückweg nicht. Auch der Teilzustand „Checkout neu, Image alt“ ist berücksichtigt. Fremdänderungen anderer Configfelder bleiben geschützt und erfordern Klärung, statt überschrieben zu werden.
4. Dienst wie oben laden und dieselbe Wirkungskontrolle auf altem Stand durchführen. Neue Images und Nachweise behalten. **Keine** Rücksetzung von `data/`, Jobzuständen, PRs oder GitHub-Issues. Persönliche Skills und Produktionsdatenbanken werden nicht angefasst.

## Fehlversuche und behobene Lücken

- Testimage besaß absichtlich `ENTRYPOINT node` und `/tmp/factory-src`; direkter Betrieb wäre falsch gewesen. Separates Releaseimage stellt exakt die alte Docker-Config wieder her.
- `FROM sha256:<lokale Image-ID>` wurde von BuildKit als Registry-Name interpretiert und abgelehnt. Lösung: vorhandenen lokalen Tag vor dem Build gegen die volle ID prüfen; Runner bindet künftig einen ID-abgeleiteten Tag.
- WORKDIR erzeugte eine zusätzliche leere Dateischicht: strikte Layerlisten-Gleichheit schlug fehl. Nachweis jetzt Prefix-Gleichheit plus überprüfter Hash der leeren 1024-Byte-Tar-Schicht; keine Codeabweichung.
- Node22 akzeptiert die Testordner nicht wie Node26. Der erste HV-Testaufruf scheiterte vor den Tests mit MODULE_NOT_FOUND; derselbe vollständige Testbestand mit expliziten `*.test.ts`-Dateien bestand. Kein Test abgeschwächt.
- Erste Helferfassung verlangte auch beim Rückweg neue Images; das hätte gerade bei defekten Kandidaten blockiert. Auf Altimage beschränkt und getestet.
- Benutzerabhängiger Docker-Kontext unter sudo war nicht nachgewiesen. Auf den belegten absoluten Studio-Socket umgestellt und getestet. Lesen per sudo ohne Passwort scheitert; keine Umgehung, Root-Schritt bleibt bei Thomas.
- Lesendes `--check` am echten Studio verweigerte wie vorgesehen den Lauf wegen des weiterhin geladenen Runners. Es wurde nichts gestoppt; dies ist ein negativer Schutzbeleg, keine vollständig bestandene Produktions-Vorabprüfung.

## Wortlaut für die spätere Freigabe

„Ich gebe Factory-Pocock-20261206-R1 gemäß Manifest 08dc5dcba82bba81f78f8cfc977cb31478bb0c8ce4698dfe9ba67612921fe1fd frei: Zielcommit 321f8a0dbc89e4f7a73e6acf0069ad78d7d43e25, Standardimage 03f0706…dda2 und HV-Image 5d9584…e8de. Umstellung erst nach beendetem und ausgewertetem Auftragsbestand; Neustart darf wartende Aufträge fortsetzen. Rückweg auf 4c3765b… und c71e486… bleibt vorgesehen. Die sudo-Schritte führe ich selbst aus.“

Die Freigabe ist erteilt; bis zum bestätigten Leerlauf und den manuellen sudo-Schritten bleiben Quellcheckout, `config.image` und Dienst unverändert. Spätere Änderungen an Code, Image-IDs oder Manifest benötigen eine neue konkrete Freigabe.
