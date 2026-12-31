# Codex-Prüfstation

Nach bestandener Abnahme prüft Codex den abgenommenen PR-Kopf unabhängig und meldet das Ergebnis im Issue. Die Karte bleibt dabei in
`factory:review`; braucht das Urteil eine Entscheidung, wechselt sie auf `factory:question`. Gemergt wird weiter nur von Hand. **Standard: aus.**

## Betriebsanleitung

Alle Handgriffe hier macht Thomas am Studio, die Factory macht keinen davon. Reihenfolge einhalten: Eingeschaltet wird erst nach bestandener Probe.

### 1. Vor dem Merge: Prompt vergleichen

`runner/codex-prompt.md` ist neu geschrieben, der bisherige Wortlaut lag der Factory nicht vor. Bitte beide nebeneinander lesen und Fehlendes ergänzen.
Ausdrücklich bestätigen: **A = gering, B = mittel, C = hoch.** Ohne eindeutige Angabe im Issue gilt C. Die Zeile `URTEIL: PASS` bzw. `URTEIL: FAIL` am Ende muss bleiben.

### 2. Anmelden und Ordner anlegen

Im Terminal des Kontos, in dem Codex laufen soll (`thomasswiderski`), nicht als root. `CODEX` ist der Pfad zum **eigenständigen Programm in genau Version 0.180.0**, nicht
zum npm-Starter. Automatische Updates dafür abschalten: Bei jeder anderen Version läuft keine Prüfung.

```bash
CODEX=/pfad/zu/codex                                   # anpassen, absolut
"$CODEX" --version                                     # erwartet: codex-cli 0.180.0
"$CODEX" login -c 'cli_auth_credentials_store="file"'  # Anmeldung mit ChatGPT, als Datei statt im Schlüsselbund
chmod 600 ~/.codex/auth.json && ls -l ~/.codex/auth.json   # erwartet: -rw------- und dein Konto als Besitzer
"$CODEX" login status -c 'cli_auth_credentials_store="file"'   # erwartet: Logged in using ChatGPT
mkdir -p "$HOME/codex-berichte"                        # Berichtsordner, Ort frei wählbar
```

Den Inhalt von `auth.json` nie ausgeben oder kopieren. Der Arbeitsordner (`workRoot`) wird bei der Probe als root angelegt.

### 3. Config eintragen, noch ausgeschaltet

In der Config des Runners (`FACTORY_CONFIG`). Bedeutung der Felder: [Einschalten](#einschalten).

```json
"codexStation": {
  "enabled": false,
  "reportDir": "/Users/thomasswiderski/codex-berichte",
  "account": "thomasswiderski",
  "codexBin": "/pfad/zu/codex",
  "workRoot": "/usr/local/var/software-factory-codex"
}
```

Stehen **mehrere Repos** in der Config, liegen die Berichte je Repo in einem Unterordner `<owner>__<repo>` des Berichtsordners. Mit nur einem Repo liegen sie direkt darin.

### 4. Probe am Studio (Voraussetzung für das Einschalten)

Ob macOS die Sperren durchsetzt, konnte die Factory nicht testen. Die Probe geht den Weg des Runners: gleiche Kontowechsel, gleiche
Übergabe des Checkouts, gleiches Sperrprofil und gleiche Sperrprobe wie vor jeder Prüfung. Sie arbeitet nur mit selbst angelegten Testdateien. Es gibt keinen Modellaufruf und keinen Zugriff
auf GitHub, und sie öffnet die Zugangsdatei nicht. `enabled` bleibt `false`. Im Checkout der Factory, als root:

```bash
cd /pfad/zu/software-factory
sudo FACTORY_CONFIG=/pfad/zur/config.json /Users/thomasswiderski/.bun/bin/bun run scripts/codex-probe.ts; echo "Exit $?"
```

Erwartet: `PROBE BESTANDEN` und `Exit 0`, davor je eine Zeile `OK` für:

| Zeile | Belegt |
|---|---|
| Kontowechsel | Befehle laufen unter der UID des Kontos, nicht als root |
| Arbeitsordner, Codex-Version | Ort, Besitzer, Rechte; genau 0.180.0 |
| Checkout | root übergibt ein Test-Repo an das Konto |
| Unter der Sperre | Checkout ist lesbar, git läuft, die Umgebung von Codex ist unsichtbar |
| Lesesperre | Testdateien in `~` und `~/.codex` sind nicht lesbar, ohne Sperre schon |
| Schreibsperre | kein Schreiben in Checkout, `~` und Temp-Ordner |
| Netzsperre | ein lokaler Testport ist nur ohne Sperre erreichbar |
| Aufgeräumt | keine Testdatei und kein Ordner bleibt liegen |

**Bei `FEHLER` oder `PROBE NICHT BESTANDEN` die Station ausgeschaltet lassen.** Die Zeile nennt den ersten gescheiterten Schritt. Die Probe nach jedem macOS- und
Codex-Wechsel wiederholen. Sie zeigt nicht, ob die Anmeldung noch gilt und ob ein Abbruch alle Prozesse beendet. Beides an der ersten echten Prüfung
ansehen, siehe [Nur am Studio nachweisbar](#nur-am-studio-nachweisbar--ungeprüft).

### 5. Runner neu starten und einschalten

1. Runner neu starten, damit er den neuen Code lädt. Vorher warten, bis kein Job läuft.
2. `enabled` auf `true` setzen. Das wirkt ab dem nächsten Durchlauf, ohne weiteren Neustart.
3. Im Log darf kein `config:warning` zur Prüfstation stehen.
4. An einer Karte in `review` die erste Prüfung mit `factory-codex-retry` auslösen und den Bericht ansehen. Karten, die schon in `review` liegen, prüft die Station sonst nicht.

### Befehlszeilen

Je als eigene Zeile in einem neuen Kommentar einer berechtigten Person (wie bei `factory-change`):

| Zeile | Wann | Wirkung |
|---|---|---|
| `factory-codex-retry` | Karte in `review` | prüft den aktuellen Kopf (neu) |
| `factory-codex-fix` | offene Codex-Rückfrage | nachbessern, der übrige Text geht als Vorgabe mit |
| `factory-codex-accept` | offene Codex-Rückfrage | Befund akzeptieren, zurück nach `review`, **kein PASS** |

Ergebnisse: PASS, FAIL, unklar, nicht ausgeführt, verworfen. Bedeutung und Rundenzählung: [Ablauf im Runner](#ablauf-im-runner).

**Grenzen:** höchstens **30 Minuten** je Prüfung, danach „nicht ausgeführt“. Höchstens eine Prüfung zugleich. Tokens stehen im Protokoll, **Kosten sind unbekannt**: Codex
meldet keinen Betrag, und es gibt keine Kosten- oder Token-Grenze.

### Abschalten

`"enabled": false` setzen und die übrigen Felder **stehen lassen**. Das wirkt ab dem nächsten Durchlauf, ebenso nach einem Runner-Neustart. Danach gilt der Ablauf ohne Station:

| Stand beim Abschalten | Was passiert |
|---|---|
| Prüfung läuft | Codex samt Kindprozessen wird beendet, der Checkout entfernt, der Platz frei. Kein Urteil, keine Runde, kein Nachtrag. Protokolliert als `codex-verworfen`. |
| Prüfung wartet auf einen Platz | entfällt |
| Automatischer Nachtrag vorgemerkt | entfällt mit einer Meldung, die Karte ist in `review`. Ein schon geschriebenes `factory-change` startet ohne die Befunde. |
| `factory-codex-fix` geschrieben, Lauf noch nicht gestartet | entfällt mit einer Meldung, die Karte geht nach `review` (auch aus `paused` und `failed`). Der Wunsch muss mit `factory-change` neu gestellt werden. |
| Rückfrage offen | Die Karte geht mit einer Meldung nach `review`, ohne Lauf. Kommentare davor lösen nichts mehr aus. |
| Nachtrag oder Nachbessern läuft schon | endet regulär |
| Vierte Karte im Stapel | bleibt stehen, siehe [Stapelzweige](stapelzweige.md#tiefe-und-pass-pflicht) |

War eine Prüfung mit `factory-codex-retry` verlangt, meldet die Factory einmal, dass sie entfällt; sonst bleibt der Abbruch ohne Kommentar.

- **Wiedereinschalten** behält Rundenzähler und Urteile. Nichts Verworfenes startet nach, Karten in `review` prüft nur `factory-codex-retry`.
- **Auch ungültige Angaben schalten ab**, zum Beispiel ein nicht eingehängter Berichtsordner (`config:warning`). Dann gilt dieselbe Tabelle: Vormerkungen und Rückfragen sind verworfen
  und kommen nicht zurück. Bei eingeschalteter, aber nicht verfügbarer Station bleibt die PASS-Pflicht für offene Vorgänger bestehen. Die Folgekarte wartet mit Angabe des Grundes.
- **Runner hart beendet, Neustart mit ausgeschalteter Station:** Der Runner sucht verwaiste Codex-Prozesse und Checkouts trotzdem und räumt sie auf. Die Angaben dazu merkt er sich beim Start jeder Prüfung in
  `state/codex-station.json` im Datenordner (Pfade und Kontoname, keine Zugänge). Das geht deshalb auch, wenn die Felder aus der Config entfernt sind. Gelingt es nicht, stehen `codex:orphan` oder
  `codex:cleanup-error` im Log, und jeder Durchlauf versucht es erneut.
- **`codex:cleanup-unknown` im Log:** Der Arbeitsordner ist nirgends mehr bekannt. Dann von Hand:

```bash
ps -axo pid,user,command | grep '[c]odex-lauf-'   # laufende Reste; nur diese Prozesse beenden
sudo ls -la /pfad/zum/workRoot                    # nur Ordner codex-lauf-<kennung> sind Reste
```

Am einfachsten ist es, die Felder mit `"enabled": false` wieder einzutragen: Dann räumt der nächste Durchlauf nach einem Runner-Neustart selbst auf.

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
oder einer anderen Angabe), der übrige Betrieb läuft weiter. **Vor dem Einschalten** muss die
[Probe am Studio](#4-probe-am-studio-voraussetzung-für-das-einschalten) bestanden sein.

## Ablauf im Runner

Code: `runner/codex-station.ts`, verdrahtet in `runner/main.ts`.

- **Start:** nur nach einer Abnahme mit `accepted`, nicht nach `unresolved`. Der Runner liest den Kopf von `factory/<n>` direkt vor dem Start
  der Abnahme und gibt ihn dem Container als Label `sf.accept-head` mit. Steht der PR beim Start der Prüfung auf einem anderen Kopf, startet nichts.
- **Karten, die beim Einschalten schon in `review` liegen**, und Abnahmen, die ohne Station gestartet wurden, prüft die Station nur auf Befehl.
- **Befehl:** Ein Kommentar einer berechtigten Person mit der eigenen Zeile `factory-codex-retry` startet die Prüfung für den aktuellen Kopf,
  nur in `factory:review` und je Kommentar einmal.
- **Plätze:** Eine Prüfung zählt in `maxParallel` und `maxParallelPerRepo`. Es läuft höchstens eine zugleich, weil sich alle eine Anmeldung teilen.
- **Während der Prüfung ruht die Karte:** kein Job, kein Nachzug. Ein `factory-change` wartet und startet danach. Liegt er schon vor dem Start
  der Prüfung vor, geht er vor. **Endet die Prüfung in einer Rückfrage, startet ein währenddessen geschriebenes `factory-change` nicht:** Es ruht mit der Karte und
  verfällt mit `factory-codex-accept`. Den Wunsch dann im Review neu stellen oder gleich als Text zu `factory-codex-fix` schreiben.
- **Neuer Kopf:** Er macht jedes frühere Urteil ungültig. Ändert sich der Kopf während der Prüfung, wird das Ergebnis verworfen und gemeldet.
  Ist der PR nicht mehr offen, die Karte geschlossen oder das Label entfernt, wird es ohne Meldung verworfen.
- **Mehrere PRs vom selben Zweig:** Es gibt kein Urteil, sondern eine Meldung, und die Karte ist wieder frei. Ebenso entfallen eine wartende Prüfung, ein vorgemerkter
  Nachtrag und eine offene Rückfrage. Den falschen PR schließen, dann `factory-codex-retry`. Ist GitHub nur vorübergehend nicht erreichbar, wartet die Auswertung.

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
- **Nachzug im Stapel:** Wird der Vorgänger vorher gemergt, bekommt die Karte einen neuen Kopf. Dann entfällt nur der Nachtrag, mit einer Meldung; Bau und
  Abnahme aus dem Nachzug laufen ohne die Befunde. Das gilt auch für ein noch nicht gestartetes `factory-codex-fix`.
- **Ein gleichzeitiges `factory-change`** startet mit dem Nachtrag in einem Lauf. Ein vorgemerkter Nachtrag geht `factory-codex-retry` vor.

### Rückfrage: nachbessern oder akzeptieren

Bei FAIL ab Runde 2 und bei „unklar“ geht die Karte auf `factory:question` und ruht. Die Meldung nennt Urteil, Runde, Kopf und Befunde. Weiter geht
es nur mit einer dieser eigenen Zeilen in einem Kommentar einer berechtigten Person **nach** der Rückfrage. Code: `runner/codex-ask.ts`, `runner/codex-station.ts`.

| Zeile | Wirkung |
|---|---|
| `factory-codex-fix` | Bau-Lauf als Änderungswunsch mit den Befunden; der übrige Text des Kommentars geht als Vorgabe mit. Danach Abnahme und nächste Runde; ein weiteres FAIL führt wieder zur Rückfrage. |
| `factory-codex-accept` | Zurück nach `review`. Person, Runde und Kopf stehen im Issue und als `codex:accepted` im Log. **Kein PASS**, keine Prüfung, kein Lauf. |

- **Alles andere startet nichts**, auch `factory-change`, `factory-retry`, `factory-resume`, `factory-codex-retry` und ein offener Zugangswechsel. Je
  Kommentar kommt ein Hinweis. Was während der Rückfrage geschrieben wurde, wirkt auch später im Review nicht. Das gilt auch für ein `factory-change`, das
  schon während der Prüfung geschrieben wurde und noch wartete: Nach `factory-codex-accept` ist es verbraucht.
- **Beide Zeilen** (auch in zwei Kommentaren, solange das Nachbessern nicht läuft): Nichts startet, beide sind verbraucht, die Factory fragt nach.
- **Neuer Kopf oder geschlossener PR:** Die Rückfrage ist hinfällig. Die Karte geht mit einer Meldung zurück nach `review`, dort gelten
  `factory-codex-retry` und `factory-change`. Ein Nachzug im Stapel wartet, solange die Rückfrage offen ist, und läuft nach der Antwort mit Bau und Abnahme.
- **PR gemergt:** Die Karte wird fertig wie aus `review`, auch wenn das Issue dabei geschlossen wurde.
- **Gewöhnliche Rückfragen** aus Prüfung, Bau und Abnahme beantwortet weiter normaler Text. Unterschieden wird am Zustand des Runners, nicht am
  Kommentartext. Ist der Zustand nicht lesbar und die letzte Statusmeldung die Abnahme, ruht die Karte mit einem Hinweis.
- **Status von Hand geändert:** Die Rückfrage gilt als überholt.
- **Station aus:** Die Karte geht mit einer Meldung zurück nach `review`, siehe [Abschalten](#abschalten).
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
und wie er auf Fehler reagiert. **Sie belegen nicht, dass macOS die Sperren durchsetzt.** Die Punkte 1 bis 4 prüft vor dem Einschalten die
[Probe](#4-probe-am-studio-voraussetzung-für-das-einschalten), den Rest zeigt erst der Betrieb:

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
- **Übrig gebliebene Prozesse:** Der Runner liest während der Prüfung jede Sekunde die Prozessliste und merkt sich alle Nachfahren von Codex mit Nummer und Startzeit.
  Bei Abbruch, Zeitgrenze, Abschalten und regulärem Ende beendet er sie, auch in eigener Sitzung und wenn ihr Elternprozess schon fort ist. Nie nach
  Namen, und eine neu vergebene Nummer trifft keinen fremden Prozess. **Nicht gefunden** wird ein Prozess in eigener Sitzung, dessen Elternprozess zwischen zwei Lesungen, also in
  unter etwa einer Sekunde, kam und wieder endete. Er läuft dann weiter, aber unter der Sperre. Fehlt `ps` oder ist die Liste nicht lesbar, beendet der Runner nur die Prozessgruppe von Codex.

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
