# Image-Check: Container-Abbild auf dem Studio genau nach Digest prüfen

Manueller Studio-Betrieb (#37), **kein Einstiegspunkt des Runners**. Ein Betreiber prüft auf dem Mac Studio ein Container-Abbild, das nur im lokalen Speicher von `colima-factory` liegt, abgeschottet gegen eine Prüfdatei aus diesem Repo. Das Ergebnis (`result.json` plus sha256) postet er als Kommentar ins Ticket; die Abnahme-Phase der Factory wertet ihn mit `factory-image-check` aus. Der Worker bekommt dabei nie Docker-Socket, Host-Rechte oder Zugriff auf den Speicher.

## Grenzen

- Kein Runner-Einstiegspunkt: Weder `runner/` noch das Job-Image, `deploy/` oder die Playbooks rufen `scripts/studio-image-check.sh` auf (durch `scripts/studio-image-check-runbook.test.ts` abgesichert). Nur ein Mensch startet das Skript auf dem Studio.
- Keine Änderung am gemeinsamen Factory-Caddy, an der Colima-Konfiguration oder an laufenden Containern. Kein `docker … prune`, kein Stoppen fremder Container, keine Limits erhöhen.
- Kein Rollout, keine Produktion, kein Merge durch die Factory. Der Prüfweg braucht keine Schlüssel.
- Ein Tag allein wird abgelehnt; geprüft wird immer genau ein Digest auf `linux/arm64`.

## 1. Voraussetzungen (Studio, nicht im Worker)

- macOS mit laufendem Profil `factory` und Docker-Kontext `colima-factory`; das zu prüfende Abbild liegt dort im lokalen Speicher.
- `jq` ab 1.6, `git`, `bash` (auch macOS-Bash 3.2) und `sha256sum` oder `shasum`; `gh` mit Schreibrecht für Kommentare im Ticket-Repo.
- Ein sauberer Checkout von `Budricks/software-factory` auf dem **gemergten Stand** des Standard-Branchs (keine lokalen Änderungen an Skript oder Prüfdatei). Die Abnahme akzeptiert nur Belege, deren `script_commit` im Standard-Branch liegt.
- Die Prüfdatei des Tickets liegt unter `checks/<ticket>.json` (z. B. `checks/30.json` für Ticket 30) und ist gemergt. Das Skript liest sie nur aus dem Repo und verweigert abweichende, nicht von git verfolgte (auch gitignorierte) Stände.
- Als normaler Betreiber arbeiten, nicht als UID 65532 (Prüf-UID im Container); enthält die Prüfdatei einen Check mit `user` `"pwuser"`, auch nicht als UID 1001 (`pwuser` im Job-Image). Sonst bricht das Skript vor jedem Containerlauf ab.
- Bei Druck auf laufende Aufträge (Speicher, CPU) verschieben, nicht andere Container stoppen.

Kurzprüfung vor dem Lauf:

```bash
cd ~/software-factory
git fetch origin && git switch main && git pull --ff-only && git status --porcelain
REF='factory30-candidate@sha256:<64 hex aus dem Ticket>'
docker --context colima-factory image inspect "$REF" --format '{{.Os}}/{{.Architecture}} {{json .RepoDigests}}'
jq --version
```

`git status --porcelain` muss leer sein. Das Inspect soll `linux/arm64` und den Digest aus dem Ticket zeigen; mehr aus dem Inspect nicht weitergeben (es enthält u. a. Umgebungswerte des Abbilds).

## 2. Prüfdatei anlegen

Format 1, unbekannte Felder werden abgelehnt. Oben ist neben `version` und `checks` optional `notes` erlaubt (nicht leere Liste nicht leerer Texte), z. B. was bewusst außerhalb des Abbilds belegt wird. Jeder Check hat einen eindeutigen `name` (`[A-Za-z0-9._-]`, 1–64 Zeichen) und ist eine von drei Arten:

- **Befehl im Container:** `argv` (Liste, `argv[0]` ist der Befehl, wird als Entrypoint gesetzt), `expect` (`"pass"` Standard oder `"fail"`), optional `exit_code` (0–255; Standard bei `pass` ist 0, bei `fail` jeder Code ≠ 0), `output_contains` (Text, der in der Ausgabe stehen muss), `timeout_seconds` (1–600, Standard 60) und `profile` (`"nonroot"` Standard oder `"root"`, siehe [root-Profil](#root-profil)). Eine Zeitüberschreitung ist immer rot, auch bei Negativfällen. Optional `user` (nur im Nicht-root-Profil) wählt den Nutzer im Container: `"65532:65532"` (Standard, Prüf-UID ohne Namen im Abbild) oder `"pwuser"` (der Nutzer, als der der Agent im Job läuft; für Lesbarkeitsprüfungen, #62). Andere Werte und `user` zusammen mit `"profile": "root"` lehnt das Skript vor jedem Containerlauf ab. Die Wahl steht in der Prüfdatei und damit über deren sha256 im Beleg; `result.json` nennt je Container-Check im Nicht-root-Profil den Nutzer (`user`). Alle übrigen Abschottungen gelten für beide Nutzer gleich.
- **Testreihe (#70):** `test_suite` (absoluter Ordner im Abbild, z. B. `"/factory/openai-worker"`), optional `test_files` (Dateien relativ zu diesem Ordner, die dort liegen müssen), `timeout_seconds` und `profile` wie oben; `argv`, `expect`, `exit_code` und `output_contains` gibt es hier nicht. Das Skript startet im Container mit leerer Umgebung eine feste Auswahl: Sie nimmt **alle** Testdateien (`*.test.ts`, `.mts`, `.js`, `.mjs`) aus dem Ordner im Abbild, damit keine Datei unbemerkt fehlt, und führt sie mit `node --experimental-strip-types --test --test-reporter=tap` aus. Nur Testreihen bekommen den tmpfs unter `/tmp` ohne `noexec` (`rw,exec,nosuid,nodev,size=64m`), weil die Tests in ihren Temp-Ordnern ausführbare Fälschungen (`gh`, `git`, `docker` …) anlegen und starten. Befehls-Checks behalten `noexec`; sonst ist die Abschottung gleich. Fehlt der Ordner, eine Datei aus `test_files` oder gibt es keine Testdatei, endet der Lauf mit Exit 3 ohne Zusammenfassung. Die Zählung kommt aus der node-test-Zusammenfassung am Ende der Ausgabe (`# tests`, `# pass`, `# fail`, `# skipped`, `# cancelled`, `# todo`) und wird **vor dem Redigieren und Kürzen** aus der vollständigen Ausgabe gelesen, steht also auch bei gekürzter `output` richtig im Ergebnis. Grün ist eine Testreihe nur bei Exit 0, mindestens einem Test und 0 fehlgeschlagenen, 0 übersprungenen (`skipped`), 0 abgebrochenen (`cancelled`) und 0 offenen (`todo`) Tests. Ein Abbruch, eine Zeitüberschreitung oder eine fehlende Zusammenfassung ist rot, und damit auch das Gesamtergebnis. Im `result.json` steht je Testreihe zusätzlich `test_suite` mit `name` (Ordner), `tests`, `pass`, `fail`, `skipped`, `cancelled`, `todo` und `exit_code`; ohne vollständige Zusammenfassung sind die Zählungen `null`. Beispiel: `{ "name": "testreihe-openai-worker", "test_suite": "/factory/openai-worker", "test_files": ["main.test.ts"], "profile": "root", "timeout_seconds": 600 }`. `factory-image-check` zeigt die Zählung an und lehnt einen Beleg ab, dessen als `pass` gemeldete Testreihe diese Regel verletzt.
- **Eingebauter Negativfall:** `{"name": …, "builtin": "wrong-digest"}`. Das Skript fragt mit einem bewusst falschen Digest nach; das Tor muss ablehnen.

Pflicht ist **mindestens ein Negativfall im Container** (Befehl mit `expect: "fail"`), der die Abschottung belegt; der eingebaute `wrong-digest` allein reicht nicht. Jeder Negativfall im Container muss belegt scheitern: `exit_code` (≠ 0) oder `output_contains` ist Pflicht. Scheitert ein Negativfall nicht wie belegt, ist das Gesamtergebnis rot. Scheitert `docker create` oder `docker start` für einen Check, ist dieser Check rot; `result.json` wird trotzdem geschrieben. Beispiel (Befehle an das Abbild anpassen; `node` und `touch` müssen darin vorhanden sein):

```json
{
  "version": 1,
  "checks": [
    { "name": "node-version", "argv": ["node", "--version"], "output_contains": "v22" },
    { "name": "kein-netz", "argv": ["node", "-e", "fetch('https://example.com').then(() => process.exit(0), () => process.exit(1))"], "expect": "fail", "exit_code": 1, "timeout_seconds": 30 },
    { "name": "kein-schreibzugriff", "argv": ["touch", "/etc/sf-image-check"], "expect": "fail", "output_contains": "Read-only" },
    { "name": "falscher-digest", "builtin": "wrong-digest" }
  ]
}
```

Die Lesbarkeits-Prüfdatei für das Job-Image ist `checks/51.json` (alle Checks als `pwuser`, siehe [Pflicht nach jedem Image-Bau](#pflicht-nach-jedem-image-bau-lesbarkeit-als-pwuser)).

Die Prüfdatei gehört nach `checks/<ticket>.json` (Nummer des Tickets, in dem der Beleg gepostet wird), kommt per PR ins Repo und ist vor dem Lauf gemergt. Die Abnahme verlangt genau diesen Pfad und prüft, dass die Datei beim `script_commit` mit derselben sha256 im Repo liegt.

## 3. Prüfung ausführen

Im sauberen Checkout, `REF` genau wie im Ticket (Name mit Digest) und ein **neuer** Ergebnisordner außerhalb des Repos:

```bash
REF='factory30-candidate@sha256:<64 hex aus dem Ticket>'
OUT="$(mktemp -d)/image-check"
bash scripts/studio-image-check.sh "$REF" checks/30.json "$OUT"
echo "Exit $?"
```

Aufruf: `studio-image-check.sh [--root-profile] <name@sha256:<64 hex>> <Prüfdatei.json> <neuer Ergebnisordner>`. Ablauf:

1. Referenz ohne Digest, ungültige Prüfdatei, root-Check ohne Schalter `--root-profile`, nicht eingecheckter Stand oder bestehender Ergebnisordner → Abbruch vor jedem Containerlauf.
2. Digest- und Plattform-Tor über `docker image inspect`: Der Digest muss zum lokalen Abbild passen (Registry-Digest oder Abbild-ID) und die Plattform `linux/arm64` sein, sonst Abbruch.
3. Je Befehls-Check ein eigener Container: `--network none`, UID/GID `65532:65532`, `--read-only` mit tmpfs unter `/tmp`, `--cap-drop ALL`, `--security-opt no-new-privileges`, 512 MB Speicher ohne Swap, 256 Prozesse, 1 CPU, `--pull never`, kein Socket- oder Host-Mount, Label `com.budricks.studio-image-check=<Lauf-ID>`. Checks mit `"profile": "root"` laufen nur mit Schalter im [root-Profil](#root-profil).
4. Ausgabe in `$OUT`: `result.json` (Format 1: `image`, `digest`, `platform`, `timestamp`, `script_commit`, `checks_file` mit Pfad und sha256, Gesamtergebnis `result`, `root_profile` (Schalter gesetzt), je Check `name`, `expect`, `profile` (`nonroot`, `root` oder `none` beim eingebauten Fall), bei Testreihen `test_suite` mit Zählung, `exit_code`, `result`, redigierte und auf 4000 Zeichen gekürzte `output`) und `result.json.sha256`.

Exitcode 0 heißt grün, 1 rot oder Abbruch (Meldung auf stderr), 130/143/129 Abbruch durch Signal. Auch ein rotes Ergebnis wird gepostet, ein Abbruch ohne `result.json` nicht (dann Ursache beheben und neu starten).

## 4. Beleg ins Ticket posten

Der Kommentar hat genau dieses Format: Marke auf eigener Zeile, `result.json` **unverändert** in einem `json`-Block, danach der Inhalt von `result.json.sha256`. Nichts von Hand am JSON ändern, sonst passt die sha256 nicht mehr. Kommentar bauen:

```bash
{
  echo '<!-- software-factory:image-check -->'
  echo '```json'
  cat "$OUT/result.json"
  echo '```'
  cat "$OUT/result.json.sha256"
} > "$OUT/kommentar.md"
```

`$OUT/kommentar.md` kurz ansehen, dann als Repo-Eigentümer posten (nur dessen Kommentare zählen; es zählt der neueste mit Marke):

```bash
gh issue comment 30 -R Budricks/software-factory --body-file "$OUT/kommentar.md"
```

Die Abnahme ruft im Job `factory-image-check <issue-nr>` (Repo aus `$REPO` oder `--repo owner/name`) auf. Grün (Exit 0) nur, wenn die sha256 zum geposteten JSON passt, der Digest dem einzigen Digest im Issue-Text entspricht, die Plattform `linux/arm64` ist, `script_commit` im Standard-Branch von software-factory liegt, `checks_file` auf `checks/<issue-nr>.json` zeigt und diese Datei beim `script_commit` mit derselben sha256 im Repo liegt und alle Checks sowie das Gesamtergebnis `pass` sind. Exit 1: Beleg fehlt, ungültig oder rot. Exit 2: Aufruf- oder gh-Fehler. Beides zählt in der Abnahme nie als bestanden.

## Pflicht nach jedem Image-Bau: Lesbarkeit als pwuser

**Anlass (#51):** Am 11.12. scheiterten nach einem Rollout alle Jobs außerhalb eines Repos mit „Der Lauf hat kein Ergebnis gemeldet“. Im Runner-Ordner auf dem Bau-Rechner hatten Dateien die Plattenrechte 600 bzw. 700; Git zeigt nur das x-Bit an, `git status` blieb sauber. Das Dockerfile übernahm diese Rechte beim COPY, im Image war `factory-report` 711 und für den Agenten (`pwuser`) unlesbar. Seit #61 setzt `image/Dockerfile` die Rechte fest (`chmod -R a+rX`); ob das im gebauten Image wirklich greift, belegt nur diese Prüfung.

Deshalb ist die **Lesbarkeitsprüfung Pflicht nach jedem Image-Bau** (`setup.sh`, `factory-rollout`, manueller Rollout und Rückweg), bevor das Image Jobs bekommt. Sie läuft über diesen Prüfweg mit der Lesbarkeits-Prüfdatei `checks/51.json`:

- `nichts-unlesbar-fuer-pwuser`: Als `pwuser` ist keine Datei unter `/factory` und `/usr/local/bin` unlesbar und jedes Verzeichnis betretbar.
- `factory-report-unbekannter-stand`: Als `pwuser` lässt sich `factory-report` ohne Netz aufrufen; ein unbekannter Stand endet mit Exit 2.
- `lesbarkeitsprobe-erkennt-unlesbares`: Gegenprobe, die Probe meldet `/etc/shadow` als unlesbar.
- `falscher-digest`: eingebauter Negativfall.

**Auf dem VPS** (kein Kontext `colima-factory`, kein `linux/arm64`) wird dieser Prüfweg nie grün. Dort gilt stattdessen die Prüfung direkt per `docker run` mit derselben Probe als `pwuser`, siehe [hostinger-vps-setup.md, Schritt 3](hostinger-vps-setup.md#3-die-factory-installieren). Auf dem Mac Studio bleibt es beim Prüfweg unten.

Aufruf im sauberen Checkout von `main` (Voraussetzungen wie in Abschnitt 1, Kontext `colima-factory`, Abbild `linux/arm64`). Ein lokal gebautes Abbild hat keinen Registry-Digest; das Skript nimmt dann die Abbild-ID als Digest an:

```bash
cd ~/software-factory
REF="software-factory-job@$(docker --context colima-factory image inspect software-factory-job:latest --format '{{.Id}}')"
OUT="$(mktemp -d)/image-check"
bash scripts/studio-image-check.sh "$REF" checks/51.json "$OUT"
echo "Exit $?"
jq -r '.result, (.checks[] | "\(.name) \(.user // "-") \(.result)")' "$OUT/result.json"
```

**Erwartet (grün):** `Exit 0`, in `result.json` `"result": "pass"`, alle vier Checks `pass`, die drei Container-Checks mit Nutzer `pwuser`; die Ausgabe von `nichts-unlesbar-fuer-pwuser` beginnt mit „Alles lesbar für Nutzer pwuser“. Danach `rm -rf "$OUT"`. Ein Beleg im Ticket ist dafür nicht nötig (die Abnahme mit `factory-image-check` akzeptiert ohnehin nur `checks/<ticket>.json` des Tickets).

**Bei Rot nicht ausrollen** (Exit 1, `"result": "fail"` oder Abbruch ohne `result.json`): Der Runner wird nicht neu gestartet, das Image bekommt keine Jobs. Die Ausgabe nennt nach „Unlesbar für Nutzer pwuser:“ die betroffenen Pfade. Ist der Runner schon mit dem neuen Image gestartet (z. B. nach `factory-rollout`), sofort den Rückweg nehmen: vorigen Stand auschecken, Image neu bauen, diese Prüfung wiederholen, erst bei Grün neu starten (siehe [Rückweg in openai-betrieb.md](openai-betrieb.md#2-version-zurück)). Ein Abbruch vor dem Containerlauf (z. B. kein Kontext `colima-factory`, andere Plattform als `linux/arm64`) zählt nie als grün.

## root-Profil

Manche Nachweise (#49) brauchen das Abbild so, wie es im OpenAI-Betrieb startet: als root, damit der Entrypoint per `setpriv` zu `pwuser` wechselt. Dafür gibt es ein root-Profil. Es ist **aus**, solange der Betreiber den Schalter nicht ausdrücklich setzt:

```bash
bash scripts/studio-image-check.sh --root-profile "$REF" checks/30.json "$OUT"
```

- **Markierung in der Prüfdatei:** Ein Befehls-Check verlangt das Profil mit `"profile": "root"`, z. B. `{ "name": "rechtewechsel", "argv": ["id", "-u"], "profile": "root", "output_contains": "0" }`. Ohne Feld (oder mit `"nonroot"`) läuft er wie bisher als `65532:65532`. Der eingebaute `wrong-digest` hat kein Profil.
- **Ohne Schalter** bricht das Skript ab, sobald die Prüfdatei einen root-Check enthält, vor jedem Containerlauf und mit den Namen der Checks. **Mit Schalter** laufen nur die markierten Checks als root, alle anderen bleiben im Nicht-root-Profil.
- **Abschottung:** Alles wie oben (`--network none`, `--read-only` mit tmpfs, `no-new-privileges`, Grenzen, `--pull never`, Label, Rückbau per `trap`, Digest- und Plattform-Tor, kein Socket- oder Host-Mount). Ein Tag ohne Digest wird auch mit Schalter abgelehnt.
- **Capabilities:** `--cap-drop ALL` plus genau SETUID, SETGID und KILL, wie im OpenAI-Betrieb (`runner/provider.ts`), keine weitere. SETUID und SETGID braucht `setpriv` für den Wechsel zu `pwuser`. KILL braucht der Arbeiter (root), um bei Zeitüberschreitung die Prozessgruppe eines Werkzeugs zu beenden, das als `pwuser` läuft (`image/openai-worker/exec.ts`); ohne KILL verweigert der Kernel dieses Signal.
- **Platzhalter statt Schlüssel:** Wo der OpenAI-Pfad einen Schlüssel erwartet, setzt das Profil nur `OPENAI_API_KEY=PLATZHALTER-studio-image-check-kein-schluessel` als festen Wert. Nie ein Wert aus der Umgebung des Betreibers; ohne Netz erreicht er keinen Anbieter.
- **Wann erlaubt:** nur für gemergte Prüfdateien (`checks/<ticket>.json`), die das root-Profil ausdrücklich verlangen, und nur durch einen Betreiber auf dem Studio. Kein Runner, kein Job-Image und keine Agenten-Anweisung setzt den Schalter (durch `scripts/studio-image-check-runbook.test.ts` abgesichert).
- **Nachweis 1 für #30 (#69):** `checks/30.json` enthält zwei root-Checks und läuft daher nur mit `--root-profile` (Befehl oben). Beide starten den echten Entrypoint als OpenAI-Lauf (root → `setpriv` → `pwuser`) mit dem Platzhalter gegen den lokalen API-Nachbau; ein Werkzeug des Arbeiters misst sich selbst. `rechtewechsel-werkzeug-als-pwuser` ist nur grün, wenn `/proc/self/status` des Werkzeugs `Uid`/`Gid` von `pwuser` (1001, alle vier Werte), `CapEff` 0 und `NoNewPrivs` 1 zeigt. Die Gegenprobe `gegenprobe-pwuser-schreibt-nicht-in-root-pfad` (`expect: fail`) legt als root `/tmp/sf69-root-eigen` (Modus 755, tmpfs, für root beschreibbar) an; das Werkzeug scheitert dort mit `Permission denied`, also an der Rechtetrennung und nicht am `--read-only`. Fehler im Messaufbau enden mit Exitcode 70 und sind in beiden Checks rot.
- **Nachweis 2 für #30 (Entscheidung A in #49, 11.12.2026):** Die Pflichtsuiten werden an zwei Orten belegt, beides steht auch in `notes` von `checks/30.json`:
  - `image/openai-worker/` läuft vollständig im Abbild, als Testreihe `testreihe-openai-worker` im root-Profil (SETUID, SETGID, KILL). Die Testreihen bekommen `/tmp` ohne `noexec` (siehe Testreihe oben).
  - `image/openai/` läuft vollständig im Worker gegen den PR-#31-Stand `8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919`, im selben Lauf wie [Nachweis 3](#nachweis-3-läufer-prüftore-verify-sha-und-wiederholungssperre-71). Im Abbild geht das nicht: `nachbau-e2e.test.ts` importiert `runner/main.ts`, `phasen.test.ts` liest Repo-Dateien, beides liegt nicht im Abbild. Das Kandidaten-Abbild bleibt unverändert. Jeder übersprungene oder abgebrochene Test ist rot.
  - Root-Skips, abgedeckt durch Nachweis 1: `phasen.test.ts` Z. 48 (OpenAI-Lauf je Phase/Workflow) überspringt als root, weil der Fall nur im Job-Image gilt. Das gilt als abgedeckt durch Nachweis 1, denn `rechtewechsel-werkzeug-als-pwuser` prüft den echten Start als root mit Wechsel zu `pwuser`.
  - `nachbau-e2e.test.ts` Z. 53 (Nachbau-E2E) überspringt als root, weil der schreibgeschützte Szenario-Ersatz dann nicht greift. Das gilt als abgedeckt durch Nachweis 1, denn `gegenprobe-pwuser-schreibt-nicht-in-root-pfad` belegt, dass `pwuser` nicht in root-eigene Pfade schreibt. Im Worker laufen beide Tests nicht als root und damit ohne Skip.
- **Was nie gepostet wird:** Platzhalter-Kontext (Umgebung des Containers, Werte rund um den Platzhalter), Umgebungswerte des Abbilds oder des Studios, Schlüssel oder Tokens, rohe Logs der Container oder des Skripts. Gepostet wird nur der Beleg aus `result.json` und `result.json.sha256`; dort steht je Check das Profil, unter dem er lief.

## Was nie gepostet wird

- Umgebungswerte (weder des Abbilds noch des Studios), also keine vollständige `docker image inspect`-Ausgabe.
- Schlüssel, Tokens, Passwörter oder `gh`-Zugangsdaten.
- Rohe Logs der Container oder des Skripts; die Ausgaben stehen nur redigiert und gekürzt in `result.json`.
- Host-Pfade, Benutzernamen oder Inhalte des Ergebnisordners außer `result.json` und `result.json.sha256`.

## Rückbau und Notrückbau

Das Skript räumt per `trap` selbst auf, auch nach Abbruch oder `Ctrl-C`: Es entfernt nur seine gemerkten Container und Container mit dem Label dieses Laufs samt anonymer Volumes (`rm -f -v`), nie per prune, und löscht einen unvollständigen Ergebnisordner. Meldet es „Rückbau unvollständig“, nur die eigenen, gekennzeichneten Container entfernen:

```bash
docker --context colima-factory ps -a --filter label=com.budricks.studio-image-check --format '{{.ID}} {{.Names}} {{.Labels}}'
docker --context colima-factory ps -aq --filter label=com.budricks.studio-image-check | xargs -r docker --context colima-factory rm -f -v
```

Kein `docker system prune`, kein Entfernen fremder Container, Netze oder Abbilder; das geprüfte Abbild bleibt im Speicher. Nach dem Posten den Ergebnisordner löschen (`rm -rf "$OUT"`).

Worker-Abnahme: Shell-Syntax und Fixture-Tests mit simuliertem `docker` bzw. `gh` (`scripts/studio-image-check.test.ts`, `scripts/factory-image-check.test.ts`, `scripts/studio-image-check-runbook.test.ts`), **kein** Studio-Zugriff im Worker.

## Nachweis 3: Läufer-Prüftore Verify-SHA und Wiederholungssperre (#71)

Dieser Abschnitt steht für sich. Derselbe Lauf belegt auch die Pflichtsuite `image/openai/` für Nachweis 2 (siehe [root-Profil](#root-profil)). Nachweis 3 für #30 läuft **im Worker**, **nicht im Studio-Container** und nicht mit `studio-image-check.sh`. Die Prüftore leben im Läufer (`runner/main.ts`), nicht im Abbild; `runner/` liegt gar nicht im Abbild. Deshalb wird der Läufer-Stand des PR-#31-Commits `8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919` direkt aus git geprüft. Docker, Studio-Speicher, `gh` und Netz sind dafür nicht nötig.

**Ausführen** (Worker oder beliebiger Checkout mit Node ≥ 22.6, `git`, `tar`; **nicht als root**, z. B. Testnutzer UID 1001, siehe `docs/stack.md`; als root überspringt die Pflichtsuite `image/openai/` zwei Fälle und der Beleg wird rot):

```bash
git cat-file -e 8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919^{commit} || git fetch origin 8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919
OUT=$(mktemp -d)
node --experimental-strip-types scripts/laeufer-pruefung.ts "$OUT/nachweis-3.json" \
  --kandidat-digest sha256:a7d9a38934ac9dd302cfe6cff592f281a50b05d6390ea30d22db340a95788fa1
echo "Exit $?"
```

Pflicht-Argument `--kandidat-digest sha256:<64 hex>`: der Digest des Kandidaten-Abbilds, genau `sha256:` und 64 Kleinbuchstaben-Hex. Gemessen wird er **nur im Studio-Beleg** (`digest` in dessen `result.json`, per `docker image inspect` auf dem Studio). Für #30 ist es der Digest aus dem Issue-Text, wie oben. Das Skript misst nichts und hat keinen Digest fest eingetragen. Fehlt das Argument oder hat es eine andere Form, ist das ein falscher Aufruf: Exitcode 2, es entsteht keine Ergebnisdatei. Optionen: `--repo <pfad>` (Standard: dieser Checkout), `--commit <ref>` (Standard: der erwartete Commit; jede andere Auflösung ist rot). Exitcode 0 grün, 1 rot, 2 falscher Aufruf.

Neben der Ergebnisdatei entsteht `<ergebnisdatei>.sha256`, im selben Format wie `result.json.sha256` beim Studio-Beleg: eine Zeile `<64 hex>  <dateiname>` (zwei Leerzeichen, Dateiname ohne Pfad, abschließendes Newline), also die Ausgabe von `sha256sum nachweis-3.json` im Ergebnisordner. Die sha256 läuft über die exakten Bytes der Ergebnisdatei.

**Ablauf** (`scripts/laeufer-pruefung.ts`):

1. Der Commit muss im Repo vorhanden sein und genau `8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919` sein. Fehlt er oder weicht er ab, ist der Beleg rot; nichts wird übersprungen.
2. `git archive` des Commits in ein Temp-Verzeichnis. Arbeitsbaum, Index und HEAD bleiben unverändert.
3. Die Fälle aus `scripts/laeufer-pruefung.faelle.ts` werden an das Testgerüst `runner/main.test.ts` **dieses Commits** angehängt (gefälschtes `gh`/`docker` des Commits). Jeder Fall läuft einzeln in einem eigenen Node-Prozess; nur dieser eine Test wird registriert.
4. Ein Fall ist grün nur mit Exit 0, genau einem bestandenen Test unter seinem Namen, nichts übersprungen. Abbruch (Signal), Zeitüberschreitung (60 s), übersprungener oder fehlender Test → rot.
5. Vorher läuft im unveränderten Stand die Pflichtsuite `image/openai/` vollständig: alle Testdateien des Ordners (Pflicht: `nachbau-e2e.test.ts`, `phasen.test.ts`) mit `node --test`, Zählung aus der TAP-Zusammenfassung. Grün nur mit Exit 0, mindestens einem Test und 0 fehlgeschlagenen, übersprungenen, abgebrochenen und offenen Tests. Fehlt der Ordner oder eine Pflichtdatei, gibt es einen Abbruch oder eine Zeitüberschreitung (600 s), ist das Ergebnis rot. Nicht als root ausführen: Dann überspringen die beiden Root-Fälle und der Beleg ist rot.

**Fälle** (je Prüftor mindestens ein Positivfall und der Pflicht-Negativfall; fehlt einer, ist der Beleg rot):

| Prüftor | Art | Fall |
|---|---|---|
| Verify-SHA | positiv | Bau-Nachweis auf dem gepushten Head bzw. Abnahme-Nachweis auf dem erwarteten PR-Head wird angenommen |
| Verify-SHA | Pflicht-Negativfall | **falscher SHA** im Bau- bzw. Abnahme-Nachweis wird abgelehnt (Lauf `failed`; bei der Abnahme wird nichts veröffentlicht) |
| Wiederholungssperre | positiv | ein verlorener Lauf startet einmal neu; nach berechtigter Freigabe startet die Abnahme erneut |
| Wiederholungssperre | Pflicht-Negativfall | **wiederholter Lauf**: zweiter Verlust startet nicht erneut; fehlgeschlagener Abnahmestart startet ohne neue berechtigte Freigabe weder Abfrage noch Container |

Ein Pflicht-Negativfall ist nur grün, wenn das Prüftor ablehnt bzw. sperrt. Lässt es durch, scheitert der Fall, und der Beleg ist rot. Das belegen die Worker-Tests in `scripts/laeufer-pruefung.test.ts` mit gezielt geschwächten Kopien des 8c8ad1b-Stands.

**Beleg und Zuordnung:** Die Pflichtsuite steht in `testreihen` (je Suite `nachweis: 2`, `name`, `dateien`, `tests`, `pass`, `fail`, `skipped`, `cancelled`, `todo`, `exit_code`, `signal`, `ergebnis`, ggf. `grund`). Sie ist über `commit` und `kandidat_digest` desselben Belegs eindeutig zugeordnet. Die Ergebnisdatei (JSON) enthält `commit` (voller geprüfter Commit), `commit_erwartet`, `kandidat_digest` (der mit `--kandidat-digest` übergebene Digest, für #30 das Manifest `sha256:a7d9a38934ac9dd302cfe6cff592f281a50b05d6390ea30d22db340a95788fa1`, auf das sich der Nachweis bezieht), `laeufer_baum` (git-Baum von `runner/` im Commit), `faelle_sha256` (Hash der Falldatei), `skript_commit` (Stand des Prüfskripts), `zeitpunkt`, `node`, Gesamtergebnis `ergebnis` (`grün`/`rot`) mit `gruende` und je Fall `name`, `tor`, `art`, `pflicht`, `erwartet`, `exitcode`, `signal`, `tests`, `bestanden`, `uebersprungen`, `ergebnis` und bei Rot `grund`. Der Digest ordnet den Beleg dem Kandidaten zu; geprüft wird der Läufer-Quellstand, aus dem dieser Kandidat gebaut wurde, nicht das Abbild selbst.

Die Abnahme kann den Prüflauf selbst im Worker ausführen.

**Beleg ins Ticket posten** (festes Postformat wie beim Studio-Beleg): Marke `<!-- software-factory:nachweis-3 -->` auf eigener Zeile, darunter die Ergebnisdatei **unverändert** in einem `json`-Block, danach der Inhalt von `nachweis-3.json.sha256`. Die Marke ist eine **eigene Marke**, nicht die Image-Check-Marke, damit `factory-image-check` den Studio-Beleg weiter eindeutig findet. Eine Überschrift („Nachweis 3 und Nachweis 2: Pflichtsuite image/openai/“, damit der Teil von Nachweis 2 unter `testreihen` auffindbar ist) steht **vor** der Marke. Nichts von Hand am JSON ändern, sonst passt die sha256 nicht mehr. Kommentar bauen:

```bash
{
  echo '### Nachweis 3 und Nachweis 2: Pflichtsuite image/openai/'
  echo
  echo '<!-- software-factory:nachweis-3 -->'
  echo '```json'
  cat "$OUT/nachweis-3.json"
  echo '```'
  cat "$OUT/nachweis-3.json.sha256"
} > "$OUT/nachweis-3-kommentar.md"
```

`$OUT/nachweis-3-kommentar.md` kurz ansehen, dann als Repo-Eigentümer posten, z. B. `gh issue comment 30 -R Budricks/software-factory --body-file "$OUT/nachweis-3-kommentar.md"`.

**Auswertung in der Abnahme** (#103): Die Abnahme ruft im Job `factory-nachweis3-check <issue-nr>` (Repo aus `$REPO` oder `--repo owner/name`) auf und wertet nur dessen Ergebnis als Beleg. Der Prüfer liest den neuesten Kommentar des Repo-Eigentümers mit der Marke `<!-- software-factory:nachweis-3 -->` (fremde Autoren werden ignoriert) und setzt einen gültigen, grünen Studio-Beleg voraus: Er ruft dafür selbst `factory-image-check <issue-nr>` auf und übernimmt dessen Digest. Grün (Exit 0) nur, wenn
- der Studio-Beleg laut `factory-image-check` gültig und grün ist,
- die sha256-Zeile zu den Bytes des json-Blocks passt (gleiche Regel wie beim Studio-Beleg; der Dateiname auf der Zeile ist frei, nur ohne Pfad),
- das Schema stimmt (`version` 1, `nachweis` 3, `commit`, `commit_erwartet`, `kandidat_digest`, `ergebnis`, `gruende`, `faelle[]`, `testreihen[]` mit ihren Typen),
- `commit` und `commit_erwartet` beide `8c8ad1b394d89aaa2d4e7ac25e209bfe7368c919` sind (Stand von PR #31),
- `kandidat_digest` gleich dem einzigen Digest im Issue-Text **und** gleich dem Digest im Studio-Beleg ist,
- `ergebnis`, alle Fälle und alle Testreihen `grün` sind und jede Testreihe die Grün-Regel erfüllt (Exit 0, mindestens ein Test, 0 fehlgeschlagen, übersprungen, abgebrochen, offen).

Exit 1: Nachweis-3-Beleg oder Studio-Beleg fehlt, ist ungültig oder rot (die Meldung nennt die Abweichung). Exit 2: Aufruf- oder gh-Fehler. Beides zählt in der Abnahme nie als bestanden. Tests: `scripts/factory-nachweis3-check.test.ts` (simuliertes `gh`, dazu ein echter Beleg aus `scripts/laeufer-pruefung.ts` mit dem Kommentar-Bau oben).
