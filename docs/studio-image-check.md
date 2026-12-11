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

Format 1, unbekannte Felder werden abgelehnt. Jeder Check hat einen eindeutigen `name` (`[A-Za-z0-9._-]`, 1–64 Zeichen) und ist eine von zwei Arten:

- **Befehl im Container:** `argv` (Liste, `argv[0]` ist der Befehl, wird als Entrypoint gesetzt), `expect` (`"pass"` Standard oder `"fail"`), optional `exit_code` (0–255; Standard bei `pass` ist 0, bei `fail` jeder Code ≠ 0), `output_contains` (Text, der in der Ausgabe stehen muss) und `timeout_seconds` (1–600, Standard 60). Eine Zeitüberschreitung ist immer rot, auch bei Negativfällen. Optional `user` wählt den Nutzer im Container: `"65532:65532"` (Standard, Prüf-UID ohne Namen im Abbild) oder `"pwuser"` (der Nutzer, als der der Agent im Job läuft; für Lesbarkeitsprüfungen). Andere Werte lehnt das Skript vor jedem Containerlauf ab. Die Wahl steht in der Prüfdatei und damit über deren sha256 im Beleg; `result.json` nennt je Container-Check den Nutzer (`user`). Alle übrigen Abschottungen gelten für beide Nutzer gleich.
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

Aufruf: `studio-image-check.sh <name@sha256:<64 hex>> <Prüfdatei.json> <neuer Ergebnisordner>`. Ablauf:

1. Referenz ohne Digest, ungültige Prüfdatei, nicht eingecheckter Stand oder bestehender Ergebnisordner → Abbruch vor jedem Containerlauf.
2. Digest- und Plattform-Tor über `docker image inspect`: Der Digest muss zum lokalen Abbild passen (Registry-Digest oder Abbild-ID) und die Plattform `linux/arm64` sein, sonst Abbruch.
3. Je Befehls-Check ein eigener Container: `--network none`, UID/GID `65532:65532`, `--read-only` mit tmpfs unter `/tmp`, `--cap-drop ALL`, `--security-opt no-new-privileges`, 512 MB Speicher ohne Swap, 256 Prozesse, 1 CPU, `--pull never`, kein Socket- oder Host-Mount, Label `com.budricks.studio-image-check=<Lauf-ID>`.
4. Ausgabe in `$OUT`: `result.json` (Format 1: `image`, `digest`, `platform`, `timestamp`, `script_commit`, `checks_file` mit Pfad und sha256, Gesamtergebnis `result`, je Check `name`, `expect`, `exit_code`, `result`, redigierte und auf 4000 Zeichen gekürzte `output`) und `result.json.sha256`.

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
