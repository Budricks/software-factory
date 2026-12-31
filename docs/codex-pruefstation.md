# Codex-Prüfstation

Nach bestandener Abnahme prüft Codex den abgenommenen PR-Kopf unabhängig und meldet das Ergebnis im Issue. Die Karte bleibt dabei in
`factory:review`; braucht das Urteil eine Entscheidung, wechselt sie auf `factory:question`. Gemergt wird weiter nur von Hand. **Standard: aus.**

## Einschalten

Config-Feld `codexStation`; wirkt ohne Neustart ab dem nächsten Durchlauf.

| Feld | Bedeutung |
|---|---|
| `enabled` | Schalter. Nur `true` schaltet ein. |
| `reportDir` | Berichtsordner, absoluter Pfad, muss vorhanden sein. **Pflicht.** |
| `account` | Konto, in dem Codex läuft und angemeldet ist, nie root |
| `codexBin` | absoluter Pfad zum eigenständigen Codex-Programm |
| `workRoot` | eigener Ordner für Wegwerf-Checkouts (siehe [Voraussetzungen](#voraussetzungen)). Nicht ändern, während eine Prüfung läuft: Der Runner sucht Reste nur im aktuellen Ordner. |

Fehlt ein Feld oder ist es ungültig, bleibt die Station aus. Der Runner meldet das einmal als `config:warning` (erneut nach einem Neustart
oder einer anderen Angabe), der übrige Betrieb läuft weiter. **Vor dem Einschalten** gelten die Punkte unter
[Nur am Studio nachweisbar](#nur-am-studio-nachweisbar--ungeprüft).

## Ablauf im Runner

Code: `runner/codex-station.ts`, verdrahtet in `runner/main.ts`.

- **Start:** nur nach einer Abnahme mit `accepted`, nicht nach `unresolved`. Der Runner liest den Kopf von `factory/<n>` direkt vor dem Start
  der Abnahme und gibt ihn dem Container als Label `sf.accept-head` mit. Steht der PR beim Start der Prüfung auf einem anderen Kopf, startet nichts.
- **Karten, die beim Einschalten schon in `review` liegen**, und Abnahmen, die ohne Station gestartet wurden, prüft die Station nur auf Befehl.
- **Befehl:** Ein Kommentar einer berechtigten Person mit der eigenen Zeile `factory-codex-retry` startet die Prüfung für den aktuellen Kopf,
  nur in `factory:review` und je Kommentar einmal.
- **Plätze:** Eine Prüfung zählt in `maxParallel` und `maxParallelPerRepo`. Es läuft höchstens eine zugleich, weil sich alle eine Anmeldung teilen.
- **Während der Prüfung ruht die Karte:** kein Job, kein Nachzug. Ein `factory-change` wartet und startet danach. Liegt er schon vor dem Start
  der Prüfung vor, geht er vor.
- **Neuer Kopf:** Er macht jedes frühere Urteil ungültig. Ändert sich der Kopf während der Prüfung, wird das Ergebnis verworfen und gemeldet.
  Ist der PR nicht mehr offen, die Karte geschlossen oder das Label entfernt, wird es ohne Meldung verworfen.

| Ergebnis | Zählt als Runde | Bedeutung |
|---|---|---|
| PASS | ja | gilt nur für genau diesen PR und Kopf |
| FAIL | ja | wird gemeldet; in Runde 1 folgt der [automatische Nachtrag](#automatischer-nachtrag), ab Runde 2 die [Rückfrage](#rückfrage-nachbessern-oder-akzeptieren) |
| unklar | ja | wird gemeldet, in jeder Runde folgt die Rückfrage |
| nicht ausgeführt | nein | Grund steht im Issue, neu nur mit `factory-codex-retry` |
| verworfen | nein | Bericht heißt danach `….verworfen-<kennung>.txt` |

**Runde:** höchste bekannte Runde des PRs plus eins, aus Zustandsdatei und vorhandenen Berichten `codex-pr<nr>-r<runde>.txt`.

**Mehrere Repos in der Config:** PR-Nummern überschneiden sich dann. Jedes Repo bekommt deshalb den Unterordner `<owner>__<repo>`, sonst
gelangten Berichte eines Repos in die Prüfung eines anderen. Berichte direkt im Berichtsordner zählen als Runde mit, werden aber nicht vorgelegt.

### Automatischer Nachtrag

Ein FAIL in **Runde 1** schickt die Karte genau einmal als Änderungswunsch zurück in den Bau, danach folgen Abnahme und Runde 2. „Unklar“,
„nicht ausgeführt“ und FAIL ab Runde 2 lösen keinen aus. Code: `runner/codex-fix.ts` und `runner/codex-station.ts`.

- **Auslöser** ist der Zustand des Runners, nicht der Kommentar. Urteil, Runde und Vormerkung stehen in einem Schreibvorgang.
- **Verbraucht** ist die Vormerkung erst, wenn der Container läuft. Er trägt das Label `sf.codex-fix`; endet der Runner direkt nach dem Start,
  erkennt der nächste Durchlauf den Nachtrag daran. Fehlgeschlagene Starts und eine Pause ohne Zugang lassen ihn vorgemerkt.
- **Befunde** kommen vollständig aus dem Bericht in den Auftrag, geschwärzt und als Daten gekennzeichnet, für Claude und OpenAI gleich. Auch
  Zugangswechsel, `factory-retry` und Rückgaben aus der Abnahme bekommen sie, bis die Karte wieder in `review` ist. Im Issue steht ein
  begrenzter Auszug.
- **Er entfällt** mit einer Meldung, wenn vor dem Start der Kopf neu, der PR geschlossen oder der Bericht nicht lesbar ist (auch über 500 KB).
  Fehlt der Bericht erst beim Fortsetzen, endet die Karte in `failed`; `factory-retry` baut dann ohne die Befunde weiter.
- **Ein gleichzeitiges `factory-change`** startet mit dem Nachtrag in einem Lauf. Ein vorgemerkter Nachtrag geht `factory-codex-retry` vor.

### Rückfrage: nachbessern oder akzeptieren

Bei FAIL ab Runde 2 und bei „unklar“ geht die Karte auf `factory:question` und ruht. Die Meldung nennt Urteil, Runde, Kopf und Befunde. Weiter geht
es nur mit einer dieser eigenen Zeilen in einem Kommentar einer berechtigten Person **nach** der Rückfrage. Code: `runner/codex-ask.ts`, `runner/codex-station.ts`.

| Zeile | Wirkung |
|---|---|
| `factory-codex-fix` | Bau-Lauf als Änderungswunsch mit den Befunden; der übrige Text des Kommentars geht als Vorgabe mit. Danach Abnahme und nächste Runde; ein weiteres FAIL führt wieder zur Rückfrage. |
| `factory-codex-accept` | Zurück nach `review`. Person, Runde und Kopf stehen im Issue und als `codex:accepted` im Log. **Kein PASS**, keine Prüfung, kein Lauf. |

- **Alles andere startet nichts**, auch `factory-change`, `factory-retry`, `factory-resume`, `factory-codex-retry` und ein offener Zugangswechsel. Je
  Kommentar kommt ein Hinweis. Was während der Rückfrage geschrieben wurde, wirkt auch später im Review nicht.
- **Beide Zeilen** (auch in zwei Kommentaren, solange das Nachbessern nicht läuft): Nichts startet, beide sind verbraucht, die Factory fragt nach.
- **Neuer Kopf oder geschlossener PR:** Die Rückfrage ist hinfällig. Die Karte geht mit einer Meldung zurück nach `review`, dort gelten
  `factory-codex-retry` und `factory-change`. Ein Nachzug im Stapel wartet, solange die Rückfrage offen ist.
- **PR gemergt:** Die Karte wird fertig wie aus `review`, auch wenn das Issue dabei geschlossen wurde.
- **Gewöhnliche Rückfragen** aus Prüfung, Bau und Abnahme beantwortet weiter normaler Text. Unterschieden wird am Zustand des Runners, nicht am
  Kommentartext. Ist der Zustand nicht lesbar und die letzte Statusmeldung die Abnahme, ruht die Karte mit einem Hinweis.
- **Status von Hand geändert:** Die Rückfrage gilt als überholt.
- **Station aus:** Die Karte ruht, kein Kommentar startet etwas.
- Wie bei jeder Rückfrage gibt es währenddessen keine Vorschau.

**Zustand:** `state/<owner>__<repo>__<n>.codex.json` im Datenordner, 0600, atomar geschrieben. Nur daraus kommt ein PASS, nie aus einem Kommentar.
Ist die Datei kaputt, gibt es kein PASS und keine Prüfung (`codex:state-error` im Log), bis sie von Hand geklärt ist. **Nicht einfach löschen:**
Dann bleiben für die Rundenzählung nur die Berichte.

**Stapel:** Mit eingeschalteter Station sind vier statt drei Karten erlaubt, und jeder offene Vorgänger braucht ein PASS für seinen aktuellen Kopf.
Regeln, Abschalten und Merge-Reihenfolge: [Stapelzweige](stapelzweige.md#tiefe-und-pass-pflicht).

**Ende des Runners:** Bei SIGTERM, SIGINT und SIGHUP sowie am Ende von `--once` bricht er eine laufende Prüfung samt Kindprozessen ab. Nach einem
harten Abbruch beendet der nächste Runner den verwaisten Codex. Er erkennt ihn am zufälligen Lauf-Ordner in dessen Aufrufargumenten, nicht am Namen
oder an der Prozessnummer. In beiden Fällen gilt die Prüfung als „nicht ausgeführt“. Grenze: War Codex schon beendet und nur ein von ihm
gestarteter Befehl läuft noch, findet der Runner diesen nicht. Er bleibt unter der Sperre.

**Auswertung:** `runs/…__codex.json` und `metrics.jsonl` mit `phase` und `provider` `codex`, Dauer, Runde, Kopf und Tokens; Kosten bleiben
unbekannt. `factory-stats` zeigt sie in einem eigenen Block.

# Isolation

So startet der Runner eine Codex-Prüfung, ohne dass PR-Code an Dateien, Zugänge oder das Netz kommt. Code: `runner/codex-isolation.ts`
(Konto, Checkout, Sperrprobe) und `runner/codex-lock.ts` (Version, Profil, Argumente).

**Grundsatz:** Lässt sich ein Schritt nicht belegen, lautet das Ergebnis „nicht ausgeführt“. Einen ungeschützten Lauf gibt es nicht.

## Nur am Studio nachweisbar / ungeprüft

Gebaut und getestet wurde unter Linux mit Attrappen für `sudo`, `codex` und `nc`. Die Tests belegen, welche Aufrufe der Runner absetzt
und wie er auf Fehler reagiert. **Sie belegen nicht, dass macOS die Sperren durchsetzt.** Vor dem Einschalten am Studio prüfen:

1. **Wirkt die Sperre?** Lesen im Heimverzeichnis und in `~/.codex`, Schreiben in Checkout, Heim- und Temp-Ordner, Netz. Die Sperrprobe
   prüft das vor jedem Lauf und verhindert ihn sonst. Besonders offen: ob die Sperre der beiden Temp-Ordner greift.
2. **Läuft git unter der Sperre?** `/usr/bin/git` verweist auf die Command Line Tools oder Xcode (`xcode-select -p`). Freigegeben ist nur
   `/Library/Developer/CommandLineTools`. Auch das prüft die Sperrprobe.
3. **Echter Kontowechsel:** `sudo -n` aus dem laufenden root-Runner heraus, samt macOS-Datenschutzfreigaben.
4. **Übergabe an ein anderes Konto:** `chown` von Checkout und Bericht. Die Tests laufen ohne root, Runner und Zielkonto haben dort dieselbe UID.
5. **Beenden:** Abbruch während eines laufenden Codex-Befehls lässt keinen Prozess übrig (`ps -axo pid,ppid,uid,command`).
6. **Anmeldung liegt als Datei vor**, nicht im Schlüsselbund. Sonst meldet die Station „nicht angemeldet“.
7. **Abgelaufene Anmeldung:** `codex login status` prüft nur, ob Zugangsdaten vorhanden sind. Ob sie noch gelten, zeigt erst der Lauf.
8. **Gleichzeitige Nutzung** von `~/.codex` durch Thomas und die Station.

Bekannte Grenzen:
- Unter der Sperre bleiben Systempfade lesbar, unter anderem `/Applications`, `/Library/Preferences`, `/etc` und `/opt/homebrew/lib`.
- Codex selbst läuft außerhalb der Sperre, denn es braucht Anmeldung und Netz. Gesperrt sind die Befehle, die es ausführt.
- `/etc/codex/config.toml`, verwaltete Vorgaben und vermutlich `~/.codex/AGENTS.md` gelten weiter. Sie gehören dem Betreiber, nicht dem PR.
- Startet ein Befehl einen Prozess in eigener Sitzung und endet Codex danach regulär, sucht der Runner nicht nach diesem Prozess. Er bliebe
  unter der Sperre. Bei Abbruch und Zeitgrenze werden auch solche Prozesse beendet.

## Voraussetzungen

| Angabe | Bedeutung |
|---|---|
| `account` | Konto, in dem Codex läuft und angemeldet ist. Nie root, auch kein anderer Name mit UID 0. |
| `codexBin` | Absoluter Pfad zum eigenständigen Programm. Der npm-Starter geht nicht: Er braucht `node`, das im festen `PATH` fehlt. |
| `workRoot` | Eigener Ordner für Wegwerf-Checkouts: Besitzer root, Modus 0711, nicht unter `/tmp` oder `/var/tmp`. Fehlt er, wird er angelegt. Das Zielkonto muss auch die Ordner darüber durchqueren dürfen; ein Ordner unter `/var/root` geht deshalb nicht. |
| `gitAuth` | Argumente und Umgebung für `git fetch` des Runners. Das Zielkonto bekommt sie nie. |

**Codex-Version:** Freigegeben ist genau **0.180.0** (`CODEX_VERSION` in `runner/codex-lock.ts`). Das ist bewusst kein Config-Feld, weil die
Wirkung der Sperren an der Version hängt. Aktualisiert sich Codex, meldet die Station „nicht ausgeführt“, bis Optionen und Sperrprobe für die
neue Version geprüft sind und die Konstante geändert ist. Automatische Updates für dieses Programm deshalb abschalten.

## Ablauf einer Prüfung

1. Konto auflösen, UID prüfen, Kontowechsel mit `id -u` belegen.
2. Arbeitsordner prüfen, Reste früherer Läufe entfernen.
3. Version und Anmeldung prüfen. Die Ausgabe von `login status` wird nur verglichen, nie protokolliert.
4. Checkout anlegen: root holt die Commits in ein Bare-Repo und gibt nur ein Pack weiter. Das Zielkonto checkt aus, ohne Hooks, Filter,
   Submodule, Remote und eigene Git-Konfiguration. Links aus dem PR werden gewöhnliche Dateien. Der Checkout hat Modus 0700.
5. Sperrprobe mit demselben Konto, Programm und Profil, ohne Modell. Sie nutzt nur selbst angelegte Testdateien
   (`.factory-codex-probe-…`), nie die Zugangsdatei.
6. Prüfung starten, Bericht ablegen (Modus 0600, Besitzer Zielkonto), Checkout entfernen.

Entfernt werden nur echte Ordner `codex-lauf-<kennung>`, die dem Runner gehören und sein Kennzeichen enthalten. Den Inhalt des Checkouts löscht
das Zielkonto selbst, damit root dort keinem Link folgen kann.

## Verwendete Optionen

Stand 31.12.2026, Codex 0.180.0. **D** = offizielle Dokumentation oder Hilfe des Programms, **Q** = nur aus dem Quellcode am Tag
`rust-v0.180.0` (nicht zugesichert), **L** = mit dem offiziellen Linux-Programm ohne Anmeldung und ohne Modell probiert. Alle Argumente
aus `codex-lock.ts` nimmt 0.180.0 an (**L**); das sagt nichts über ihre Wirkung unter macOS.

| Option | Zweck | Beleg |
|---|---|---|
| `default_permissions`, `permissions.<name>.filesystem` mit `":root"="deny"`, `":minimal"="read"`, `":workspace_roots"` | Befehle lesen nur Checkout und Systempfade, schreiben nirgends | D [1] |
| `permissions.<name>.network={enabled=false}` | kein Netz für Befehle | D [1] |
| `":tmpdir"`, `":slash_tmp"`, `/private/tmp`, `/private/var/tmp` auf `deny` | `:minimal` öffnet diese Ordner unter macOS auch zum Schreiben | Q [2] |
| kein `--sandbox`, kein `sandbox_mode` | beide setzen das Profil außer Kraft und geben die ganze Platte zum Lesen frei | D [1] |
| `--ignore-user-config`, `--ignore-rules`, `--strict-config`, `--no-subagents` | nur die Angaben aus dem Code gelten; unbekannte Schlüssel brechen ab | D [3] |
| kein `--trust` | `.codex/` aus dem PR (Config, Hooks, Regeln, MCP) wird nur in vertrauten Projekten geladen | D [4], [5] |
| `project_doc_max_bytes=0` | `AGENTS.md` aus dem PR wird nicht geladen | Q [6], L |
| `project_doc_fallback_filenames=[]`, `project_root_markers=[]` | keine Ersatznamen, keine Suche in Elternordnern | D [7] |
| `skills.include_instructions=false`, `skills.bundled.enabled=false` | keine Skills; für Skills aus dem PR ist die Wirkung nicht nachgewiesen | D [8] |
| `features.*=false`, `mcp_servers={}`, `--web-search disabled` | keine Wege am Profil vorbei (Apps, Hooks, Plugins, Browser, Websuche) | D [5], [8] |
| `shell_environment_policy`, `allow_login_shell=false` | Befehle sehen nur `PATH` und `LANG` | D [7], [8] |
| `approval_policy="never"` | keine Rückfragen im unbeaufsichtigten Lauf | D [8] |
| `cli_auth_credentials_store="file"` | Anmeldung aus der Datei, nicht aus dem Schlüsselbund | D [9] |
| kein `forced_login_method` | würde den Nutzer bei Abweichung abmelden | D [9] |
| `--ephemeral`, `--json`, `-` | keine Sitzungsdateien, Ereignisse auf stdout, Prompt per stdin | D [4] |
| `codex sandbox -P <profil> -C <ordner>` | Sperrprobe ohne Modell. Liest anders als `exec` auch `~/.codex/config.toml`; das Profil kommt trotzdem aus den Argumenten | D [3], Q [10], L |
| `codex login status` | Exit 0 und die Zeile `Logged in using ChatGPT` (auf stderr) | D [11], Q [12] |
| `sudo -n -H -u <konto> --`, `env -i` | Kontowechsel ohne Rückfrage, Umgebung nach Positivliste. `uid`/`gid` beim Start ignoriert Bun vor 1.4.0 [13] | D `man sudo` |

Quellen:
[1] <https://learn.chatgpt.com/docs/permissions.md> ·
[2] <https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/sandboxing/src/seatbelt_scratch.rs> ·
[3] `codex exec --help`, `codex sandbox --help` ·
[4] <https://learn.chatgpt.com/docs/non-interactive-mode.md> ·
[5] <https://learn.chatgpt.com/docs/config-file/config-basic.md> ·
[6] <https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/agents_md.rs> ·
[7] <https://learn.chatgpt.com/docs/config-file/config-advanced.md> ·
[8] <https://learn.chatgpt.com/docs/config-file/config-reference.md> ·
[9] <https://learn.chatgpt.com/docs/auth.md> ·
[10] <https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cli/src/debug_sandbox.rs> ·
[11] <https://learn.chatgpt.com/docs/developer-commands.md> ·
[12] <https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cli/src/login.rs> ·
[13] <https://github.com/oven-sh/bun/pull/33060>
