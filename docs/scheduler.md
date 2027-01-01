# Vergabe der Agent-Plätze

Code: `runner/scheduler.ts` (reiner Planer, Tests in `runner/scheduler.test.ts`), angebunden in `tick()` in `runner/main.ts`.

## Selbstauffüller (66A)

Zur Aktivierung den Block `_autoFill` aus [der Konfigurationsvorlage](../factory.config.example.json)
als `autoFill` in die Runner-Konfiguration übernehmen. Die überwachten Projekte stehen weiterhin in
`repos`, die Platzanzahl in `maxParallel` (bei Thomas 6). Ohne aktivierten Block bleibt die bisherige
Vergabe erhalten. Neue Repos bekommen das Label `factory:halt` beim Einrichten. Bei bestehenden Repos
das Label vor der ersten Verwendung ergänzen. Der Runner hält die Sperre bei Statuswechseln aufrecht.

**Version 1** vergibt freie Plätze in jedem Poll, auch nach dem Abschluss eines Containers im selben Poll.
Es ist kein Startsignal einer KI-Sitzung nötig. Zuerst kommt `Budricks/openclaw-betrieb`, dann
`Budricks/hausverwaltung`, danach die übrigen Projekte in der Reihenfolge von `repos`.
Innerhalb eines Projekts zählt das Erstellungsdatum der Karte, bei Gleichstand die kleinere Nummer.
Das Projektlimit `maxParallelPerRepo` und Abhängigkeiten gelten weiter.

- `blocked` enthält vollständige Kartenkennungen, anfangs `Budricks/openclaw-betrieb#560` bis
  `#566`. `factoryAllow` enthält einzeln zugelassene Nummern des Factory-Repos und ist anfangs leer.
  `factory:halt` und die Sperrliste haben Vorrang. Vor dem Containerstart prüft der Runner nochmals
  den offenen Zustand, das Auftragslabel und die Statuslabels.
- Eine freigegebene Karte (`approved`) ist beim nächsten Poll für den Bau (`build`) startbereit.
  Nach erfolgreichem Bau ist die Karte in `accepting` für die Abnahme (`accept`) startbereit.
  Beide Übergänge nutzen die normale Platzvergabe und brauchen keinen zusätzlichen Kommentar.
- Kein automatischer Start aus `question`, `rejected`, `review` oder `done`.
  Berechtigte Antworten auf Rückfragen und Ablehnungen sowie ein ausdrückliches `factory-change`
  bleiben möglich. Für `paused` gilt weiter `factory-resume`. Merge, Deploy und Freigaben bleiben beim Menschen.
  Für eine Antwort oder einen manuellen Retry muss GitHub die Reihenfolge belegen: Das aktuelle
  Statuslabel wurde gesetzt, die Factory hat dazu eine Statusmeldung geschrieben und anschließend hat
  eine berechtigte Person geantwortet. Fehlt die Meldung oder ist der Verlauf nicht lesbar, bleibt
  die Karte gesperrt. Ein erneuter Wechsel auf dasselbe Label macht frühere Antworten ungültig.
- Für `failed` zählt nur die beim Abschluss gespeicherte Fehlerklasse. Automatisch wiederholbar sind
  ein strukturiertes Anbieterlimit, ein Abbruch ohne Ergebnis (Exit 130, 137 oder 143)
  und eine vom Runner bestätigte Unterbrechung des Abo-Workers durch einen Neustart.
  Nach einem Neustart erkennt der Runner verlorene Läufe an `checking` oder `working` ohne Container.
  Unbekannte Fehler, ein gescheiterter Patchfilter und unlesbarer Kartenzustand sperren automatische Starts.
  Alte Fehlermeldungen ohne eindeutigen Befund bleiben zur manuellen Prüfung stehen.
- Eigenständige Job-Container laufen über einen Runner-Neustart hinweg weiter. Der Poll liest
  ihren Exit-Code und wertet das Ergebnis im Job-Ordner aus. Ein Abo-Container mit offener Anfrage
  braucht dagegen seinen Host-Worker. Ist dessen Prozess beendet, antwortet der Runner auf das
  Ticket mit einem Neustartfehler. Der Container beendet sich selbst. Der Laufbericht und die Karte
  nennen den Grund. Nach bestandenen Prüftoren plant der Runner die ursprüngliche Phase erneut ein.
  Ohne Selbstauffüller gilt die Grenze von einem Wiederanlauf für verlorene Läufe.
- Höchstens zwei automatische Wiederholungen je Karte und Kalendertag in `Europe/Berlin`.
  Zugangswechsel und GitHub-Wiederaufnahmen zählen mit. Für GitHub gilt zusätzlich die dauerhafte
  Grenze von drei Wiederaufnahmen je Karte. Eine aktive GitHub-Pause stoppt jede weitere Vergabe.

Nach jedem Poll steht im Runner-Log unter `capacity` und im lokalen Laufbericht `<dataDir>/capacity.json`
beispielsweise **4 von 6 belegt, Vorrat 3**. Der Vorrat zählt verbleibende startfähige Karten.
Ab zehn Minuten durchgehend freier Kapazität nennt `reason` den Grund `Vorrat leer` oder `Sperre`.
Bei `Ratenlimit-Pause` misst der Runner die Belegung lokal und kennzeichnet den zuletzt bekannten
Vorrat mit `stockAsOf` (vor der ersten Erhebung `null`). Die Datei enthält nur Betriebsdaten.

## Priorität und Alterung ohne Selbstauffüller

Gilt für die Reihenfolge **innerhalb eines Repositories**. Welches Repository als Nächstes einen Platz bekommt,
entscheidet weiter die Reihum-Regel (wenigste laufende Jobs, dann am längsten nicht bedient, dann Config-Reihenfolge);
das Repo startet dann den Auftrag, der nach dieser Regel vorn liegt.

### Regel

Jeder startfähige Auftrag hat einen **Wartebeginn** und eine **Art**. Daraus ergibt sich seine Wartemarke:

    Wartemarke = Wartebeginn − Vorsprung(Art)

Die kleinste Wartemarke startet zuerst; bei Gleichstand die kleinere Issue-Nummer.

| Art (`JobKind`) | Wann                                                                 | Vorsprung |
|-----------------|----------------------------------------------------------------------|-----------|
| `accept`        | unabhängige Abnahme (`factory:accepting`)                            | 240 min   |
| `rework`        | Rückläufer aus der Abnahme, Änderungswunsch am PR (`change-request`) | 240 min   |
| `codex`         | Codex-Prüfung nach bestandener Abnahme, höchstens eine zugleich ([Prüfstation](codex-pruefstation.md)) | 240 min |
| `resume`        | Wiederaufnahme: Antwort auf Frage/Ablehnung, Retry nach Fehler oder verlorenem Lauf | 120 min |
| `build`         | Bau nach Freigabe (`factory:approved`)                               | 60 min    |
| `check`         | neue Prüfung (`factory:new`)                                         | 0 min     |

Zuordnung: `jobKind(phase, mode)` in `runner/scheduler.ts`; die Werte stehen in `HEAD_START_MINUTES`.

Startfähig wird ein Auftrag im Review (`factory:review`, offener PR) nur durch einen Kommentar einer berechtigten Person
mit der eigenen Zeile `factory-change`; ein fehlgeschlagener Auftrag (`factory:failed`) nur mit `factory-retry`, ein
pausierter (`factory:paused`) nur mit `factory-resume` (Erkennung in `runner/command.ts`). Gewöhnliche Kommentare im Review
oder nach Fehlschlag starten nichts, der Runner schreibt sie einmal je Kommentar als `kommentar-ohne-befehl` ins runner.log
und antwortet einmal je Kommentar mit einem Hinweis auf die fehlende Zeile (Marker `<!-- software-factory:hinweis -->`; der
Hinweis ist keine Statusmeldung und setzt den Stand „Kommentare seit der letzten Factory-Meldung“ nicht zurück, so entsteht keine Schleife;
er nennt in einer verborgenen Zeile `<!-- zu: … -->` die beantworteten Kommentare und erscheint nicht im Prompt des Agenten).
Gibt es im Review keinen offenen PR mehr (z. B. ohne Merge geschlossen), lautet der Hinweis stattdessen „Kein offener Pull Request – PR wieder öffnen
oder neues Issue anlegen“, auch auf eine Zeile `factory-change` (Ereignis `befehl-ohne-pr` im runner.log, einmal je Kommentar).
Der Runner liest alle Kommentare eines Issues, auch über 100 hinaus (Folgeseiten per GraphQL nur bei Bedarf); fehlt eine Folgeseite,
bleibt das Repo in diesem Durchlauf wie bei einer fehlenden Issue-Seite ohne Vergabe.
Eine Befehlszeile zählt auch im Codeblock (```), wie bei `factory-resume`; die Meldungen der Factory zeigen sie dort zum Kopieren.
Bei Rückfrage oder Ablehnung genügt weiterhin normaler Text als Antwort, ohne Befehlszeile. Ausnahme ist die [Rückfrage der Codex-Prüfstation](codex-pruefstation.md#rückfrage-nachbessern-oder-akzeptieren): Dort gelten nur `factory-codex-fix` und `factory-codex-accept`. Die interne Fortsetzung über die Zugangs-Kaskade braucht keinen Kommentar, außer der Auftrag steht inzwischen auf `factory:failed` (z. B. Dockerfile nach `factory-resume` abgelehnt): dann setzt erst `factory-retry` fort.

### Begründung

- **Laufende Arbeit zuerst abschließen.** Eine Abnahme oder ein Rückläufer hat schon einen offenen PR und viel Arbeit
  hinter sich; sie gehen vor, damit Ergebnisse fertig werden, statt dass ständig Neues angefangen wird. Bau vor Prüfung
  aus demselben Grund (die Prüfung hat das Issue schon freigegeben).
- **Alterung statt fester Rangfolge.** Ein Vorsprung ist eine begrenzte Zeitgutschrift, kein absoluter Vorrang. Eine
  neue Prüfung, die länger als **240 Minuten (4 Stunden)** wartet, hat eine kleinere Wartemarke als jeder neu
  hinzukommende Auftrag, egal welcher Art. Danach kann sie nur noch von Aufträgen überholt werden, die schon vor ihr in
  der Schlange standen; die sind endlich, also startet sie sicher. Allgemein: Ein Auftrag der Art X wird von Neuzugängen
  höchstens `240 − Vorsprung(X)` Minuten lang überholt.
- **Warum 4 Stunden?** Ein Phasenlauf dauert typischerweise 20–90 Minuten. Bei zwei Plätzen werden in 4 Stunden mehrere
  Abnahmen/Rückläufer fertig, bevor eine Prüfung vorgezogen wird; gleichzeitig wartet eine neue Anforderung nicht
  länger als einen halben Arbeitstag nur wegen der Priorität. Die Werte sind Konstanten und können nach Erfahrung
  angepasst werden (Test „Alterung: neue Prüfung kommt spätestens nach 4 Stunden …“ mit anpassen).

### Wartezeit und Phasenwechsel

- Der Wartebeginn steht dauerhaft in `dataDir/waiting-since.json` (`{"owner/repo#12": {"kind": "check", "since": "…"}}`),
  nicht im Prozessspeicher. Ein Neustart des Runners ändert die Reihenfolge deshalb nicht. Die Fortschreibung macht die
  reine Funktion `trackWaiting()`.
- Ein Auftrag bekommt seinen Wartebeginn, wenn der Runner ihn zum ersten Mal als startfähig sieht (Genauigkeit: ein
  Abfrageintervall, `pollSeconds`). Solange seine Art gleich bleibt, bleibt der Wartebeginn, auch wenn ein Start
  fehlschlägt.
- **Phasenwechsel** (z. B. Prüfung → Bau, Abnahme → Rückläufer, Frage beantwortet): Der Auftrag wird mit der neuen
  Art eingeordnet, und seine Wartezeit beginnt mit der neuen Phase. Zeit, in der er lief oder auf eine Antwort wartete,
  zählt nicht als Wartezeit auf einen Platz – sonst bekäme er doppelten Vorrang.
- Ist ein Auftrag kein Kandidat mehr (gestartet, Frage gestellt, Label entfernt, geschlossen), fällt sein Eintrag weg.
  Schlägt die Abfrage eines Repos in einem Durchlauf fehl, bleiben dessen Einträge unverändert.

### Improve

- Ein laufender Verbesserungs-Lauf belegt einen globalen Platz (`otherBusy`).
- Improve startet nur auf einem Platz, der nach der Vergabe an alle regulären Aufträge übrig bleibt (`Plan.spare`).
- **Entscheidung:** Wartet irgendein regulärer Auftrag, auch nur wegen des Projektlimits, startet kein Improve.
  Begründung: Improve läuft lange; sobald im betroffenen Repo ein Job endet, wäre der globale Platz sonst durch Improve
  belegt und der reguläre Auftrag müsste weiter warten. Die Improve-Anforderung (`improve-requested` bzw. das
  `everyDays`-Intervall) bleibt bestehen und wird ausgeführt, sobald die Warteschlange leer ist.

## Reservierung und Störfälle

- **Belegte Plätze kommen nur aus Docker.** Jeder Durchlauf zählt die laufenden Job-Container (`docker ps`) plus einen
  laufenden Verbesserungs-Lauf. Nichts wird über Durchläufe hinweg hoch- oder heruntergezählt. Ein Neustart des Runners
  sieht deshalb sofort alle laufenden Jobs; sie zählen gegen das globale und das Projektlimit.
- **Start einzeln, Platz bei Fehlschlag zurück.** Der Runner startet die Kandidaten des Planers einzeln und plant nach
  jedem Versuch neu. Schlägt ein Start fehl (Log `job:start-failed`), zählt der Auftrag nicht als gestartet, ein halb
  angelegter Container wird entfernt und der Platz geht noch im selben Durchlauf an den nächsten Kandidaten (aber nicht
  an Improve: der Auftrag wartet ja weiter). Label, Board-Spalte, Übernahme-Kommentar und Wartebeginn bleiben
  unverändert, denn der Runner setzt den Status erst, wenn `docker run` gelungen ist. Bei einem verlorenen Lauf wird
  auch der Wiederholungsversuch nicht verbraucht. Der Auftrag kommt in einem späteren Durchlauf als normaler Kandidat
  wieder dran.
- **Kein Doppelstart.** Es läuft höchstens ein Durchlauf gleichzeitig (überlappende werden mit `tick:skipped`
  übersprungen). Vor jedem Start fragt der Runner Docker direkt, ob der Container des Auftrags schon läuft
  (`job:already-running`); dann belegt dieser den Platz und wird weder ersetzt noch neu gestartet. Je Auftrag gibt es
  genau einen Container-Namen, also höchstens einen aktiven Lauf.
- **Gesenktes Limit.** Laufende Jobs werden nie wegen eines Limits abgebrochen. Neue Jobs starten erst, wenn weniger
  Jobs laufen als das neue globale bzw. Projektlimit erlaubt.
- **Gebündelte Suche.** Je acht konfigurierte Repos teilen sich eine GraphQL-Anfrage für offene Issues mit dem
  konfigurierten Label (standardmäßig `factory`) und für ausstehende Abschlüsse mit `factory:review`.
  Bei einer vollen Trefferseite sucht der Runner nur noch in den übrigen Repos. Neue Karten werden im nächsten
  Durchlauf nach ihrer Aufnahme in den GitHub-Suchindex sichtbar.
- **Vollständige Kandidatenliste.** Nur für Repos mit offenen Treffern liest der Runner alle Seiten der
  Repository-Abfrage. Bei einem Seitenfehler vergibt er aus diesem Repo keine Aufträge. Eine fehlerhafte Suchgruppe
  blockiert die anderen Gruppen nur bei einem Ratenlimit. Für laufende Container, Vorschauen, Prüfungen und
  ausstehende Abschlüsse bleiben gezielte Kontrollen auch nach Schließung der letzten Karte möglich.
- **Stopp nur nach Bestätigung.** Fehlt ein laufender Auftrag in der Liste, fragt der Runner das Issue einzeln ab.
  Nur bestätigter Labelentzug oder ein bestätigtes geschlossenes Issue lösen den Stopp aus. Bei unklarer Sicht oder
  fehlgeschlagenem Stopp zählt der Container weiter, solange Docker ihn als laufend meldet.
- **Verlorene Läufe** werden wie bisher höchstens einmal automatisch neu gestartet, danach `failed`.
- **Sub-Issues** bekommen nie einen eigenen Lauf; sie gehören zum Lauf ihres Elternauftrags.

## Bei einem GitHub-Ratenlimit

Sobald der Runner einen Ratenfehler erkennt, stellt er seine GitHub-Aufrufe und neue Starts für alle Repos ein.
Bereits laufende Container behalten ihr Zeitlimit. Die Auswertung beendeter Container wartet bis zum nächsten
Versuch. Der Runner erkennt eine Sperre nur an der Antwort von `gh api --include` (HTTP 429,
403 mit Wartefrist oder erschöpftem Kontingent, bei GraphQL auch HTTP 200 mit passendem Header
und Fehlertyp `RATE_LIMITED`). Text in Karten, Jobausgaben oder Fehlermeldungen löst keine Sperre aus.
Unterbricht die Sperre einen Runner-Aufruf der Zusatzstufe, merkt der Runner das betroffene Ticket
und setzt die Phase nach der Pause fort. Nach drei solchen Wiederaufnahmen pro Karte führt eine
weitere Unterbrechung zu `failed` mit Begründung. Ein ausstehender Abschluss kostet keinen neuen Start.

`Retry-After` (Sekunden oder HTTP-Datum) hat Vorrang, auch bei kurzen Fristen. Danach gilt bei
erschöpftem Kontingent `X-RateLimit-Reset`. Fehlen beide, beginnt die Pause bei einer Minute und
verdoppelt sich bei weiteren Sperren bis auf eine Stunde. Der erste vollständige Durchlauf ohne
Ratenfehler setzt die Stufe zurück.

Die Frist in `data/github-pause.json` übersteht einen Neustart. `data/runs/github-pause.json` zeigt
`waiting` mit Stufe (`attempt`) und frühestem Wiederanlauf (`until`, UTC), danach `resumed` mit `resumedAt`.
Im Runner-Log stehen `github:paused` und `github:resumed`. Der Laufbericht und die Metrik einer wegen
GitHub wartenden Karte enthalten die Frist unter `githubPause`.

## Wartegründe

Bekommt ein Auftrag in einem Durchlauf keinen Platz, nennt der Runner genau **einen** Grund. Er steht

- im Runner-Log: `plan` nennt die zunächst eingeplanten Starts. Erst `plan:result` nennt die Wartegründe nach allen
  Startversuchen und Neuvergaben, z. B. `{"event":"plan:result","waiting":[{"job":"a/b#7","reason":"global-limit"}]}`.
  Ein gestarteter Ersatzauftrag taucht dort nicht als wartend auf; Starts und Fehlschläge stehen in `job:started` und
  `job:start-failed`;
- auf dem Board als **Schritt** des Items („Wartet: …“), in der Spalte, in der das Issue gerade steht.

| Grund (`reason`) | Board-Schritt                  | Bedeutung                                                                                                   | Was hilft |
|------------------|--------------------------------|-------------------------------------------------------------------------------------------------------------|-----------|
| `global-limit`   | Wartet: globales Limit         | Alle globalen Plätze (`maxParallel`) waren bereits belegt oder wurden nach dem fehlgeschlagenen Startversuch anderweitig belegt. | Abwarten, bis ein Job endet. |
| `repo-limit`     | Wartet: Projektlimit           | Das Repo hat bereits `maxParallelPerRepo` laufende Jobs. Hat Vorrang vor den anderen Gründen.               | Abwarten, bis ein Job dieses Repos endet. |
| `next-round`     | Wartet: nächste Runde          | Andere Aufträge kamen bei der fairen Vergabe zuerst, oder trotz freiem Platz kam kein Start zustande und der Runner versucht es erst in der nächsten Runde erneut. | Abwarten; bei wiederholten Ausfällen `job:start-failed` bzw. `net:down` prüfen. |
| `dependency`     | Wartet: Abhängigkeit/Antwort   | Bekannt, aber nicht startfähig: Offene GitHub-Abhängigkeit, Stapel zu tief oder Vorgänger ohne nötiges Codex-PASS ([Stapelzweige](stapelzweige.md#tiefe-und-pass-pflicht)), Rückfrage (`factory:question`) oder Ablehnung (`factory:rejected`) ohne neue Antwort. | Blocker schließen, auf dem Issue antworten bzw. die Spec überarbeiten und kommentieren. |

Regeln:

- **Nur bei Änderung.** Der zuletzt geschriebene Grund je Auftrag steht in `dataDir/wait-reasons.json`
  (`{"owner/repo#12": "approved:global-limit"}`, Spalte und Grund). Gleicher Grund in derselben Spalte → kein
  Board-Aufruf, auch nicht nach einem Neustart des Runners. Das Log nennt den Grund trotzdem in jedem Durchlauf.
- **Kein Issue-Kommentar.** Wartegründe erscheinen nie als Kommentar und ändern kein Status-Label.
- **Start.** Sobald der Job startet, setzt der Runner die Spalte des Jobs und leert den Schritt; danach zeigt das Board
  den normalen Schritt des Jobs (Architektur, Umsetzung, Tests). Der Eintrag in `wait-reasons.json` fällt weg.
- **Freier Platz ist kein Fortschritt.** Ist ein Auftrag eingeplant, startet aber nicht (z. B. kein Netz im Container,
  Startfehler), bleibt er mit seinem Wartegrund in derselben Spalte. Ein Fortschrittsstatus setzt einen erfolgreichen
  Start oder ein bestandenes Tor voraus.
- Die GitHub-GraphQL-Abfrage benötigt die Felder `parent` und `blockedBy` (mit `gh` 2.106.0 geprüft).
  Eine fehlgeschlagene Repo-Abfrage startet dort keine Jobs. Nicht vollständig gelistete Abhängigkeiten blockieren vorsorglich.
- `dependency`-Aufträge zählen nicht als wartende Warteschlange: Sie halten Improve nicht auf und
  bekommen keine Wartemarke für die Alterung.
- Ältere Boards bekommen die Schritte „Wartet: …“ beim Start des Runners automatisch ergänzt (einmalig, nur wenn
  Schritte fehlen). Die vorhandenen Schritte behalten dabei ihre IDs, gesetzte Werte auf den Items bleiben also stehen;
  nur ihre Farbe wird auf Grau und ihre Beschreibung auf leer gesetzt.

## Board aufräumen: Karten archivieren, PR-Karten auf „Fertig“

Der Runner gleicht das Board (falls `project` konfiguriert ist) beim Start und danach **höchstens einmal je Stunde** ab,
nicht in jedem Durchlauf. Was dabei passiert, steuert der Schalter `project.archive` in der Config:

| Stellung            | Wirkung |
|---------------------|---------|
| `off`               | Kein Abgleich. Der Runner liest das Board dafür nicht, archiviert nichts und verschiebt keine PR-Karte. |
| `dry-run` (Vorgabe) | Probelauf: Der Runner liest das Board und protokolliert je betroffener Issue-Karte `board:would-archive` und je betroffener PR-Karte `board:would-move-pr`. Er archiviert und verschiebt nichts. Fehlt der Schalter oder hat er einen unbekannten Wert, gilt `dry-run`. |
| `on`                | Der Runner archiviert die betroffenen Issue-Karten und setzt betroffene PR-Karten auf „Fertig“, zusammen höchstens **10 Änderungen je Abgleich**. |

```json
{ "project": { "owner": "DEIN-GITHUB-NAME", "number": 1, "archive": "dry-run" } }
```

Die Config wird in jedem Durchlauf neu gelesen; eine Änderung wirkt ohne Neustart beim nächsten fälligen Abgleich.
Empfohlen: erst im Probelauf die `board:would-archive`- und `board:would-move-pr`-Einträge prüfen, dann auf `on` stellen.

**Auswahlregel.** Der Runner fasst nur Karten an, die **die Factory selbst geführt hat**. Eine Karte kommt nur in Frage,
wenn alles gilt:

1. Sie ist eine Issue-Karte, nicht archiviert, und das Issue stammt aus `repos`.
2. Das Issue ist **kein Sub-Issue** (hat kein Eltern-Issue). Sub-Issue-Karten bleiben immer stehen, offen wie geschlossen;
   GitHub legt sie mit „Auto-add sub-issues to project“ automatisch an, sie tragen nie `factory`.
3. Die Karte **hat einen Status** (Spalte nicht leer). Karten ohne Status bleiben immer stehen.
4. Die Spalte ist eine **Factory-Spalte** („Neu“, „In Prüfung“, „Rückfrage“, „Abgelehnt“, „Freigegeben“, „In Arbeit“,
   „Abnahme“, „Review“, „Fertig“, „Fehlgeschlagen“, „Pausiert“) **oder** das Ticket trägt ein Label `factory:*`. Von Hand
   angelegte Karten in eigenen Spalten (z. B. „Vorgemerkt“) ohne `factory:*` bleiben stehen.

Eine solche Karte wird archiviert, wenn ihr Issue

- **geschlossen** ist, außer auf dem Fertig-Pfad (Spalte „Fertig“, Label `factory:done` oder `factory:review` mit
  gemergtem PR: diese Karten bleiben in „Fertig“ stehen), oder
- **offen** ist, aber das Label `label` (`factory`) nicht mehr trägt. Hat das Issue mehr als 100 Labels, gilt das
  nicht als bewiesen, die Karte bleibt.

**Ausnahme `cg`.** Karten **offener** Tickets mit dem Label `cg` archiviert der Abgleich nie, unabhängig von Spalte und
übrigen Labels; auch der Probelauf protokolliert für sie kein `board:would-archive`. Das sind Aufträge an
Code-Guardian-Sitzungen: Sie stehen ohne Label `factory` auf dem Board, ihre Spalte führt der Leitstand. Das Label wird
wie die übrigen ohne Rücksicht auf Groß-/Kleinschreibung erkannt (`cg`, `CG`). **Geschlossene** `cg`-Tickets laufen
weiter durch die Regel für geschlossene Tickets und werden archiviert. `cg` startet keinen Lauf; das tut nur `factory`.

Issue-Karten werden archiviert statt in eine Endspalte verschoben, weil so keine Spalte und kein Feld des Boards geändert
wird. Karten aus anderen Repos und Entwürfe bleiben unberührt; bereits archivierte Karten fasst der Runner nicht an.

**PR-Karten auf „Fertig“.** PR-Karten archiviert der Abgleich nie. Er setzt stattdessen die Spalte (Feld „Status“) einer
PR-Karte auf **„Fertig“**, wenn alles gilt: Der PR stammt aus `repos`, die Karte ist nicht archiviert, der PR ist
**gemergt oder geschlossen**, und die Karte steht nicht schon in „Fertig“. Das gilt anders als bei Issue-Karten auch für
PR-Karten **ohne Status** (Spalte „No Status“); sie stehen im Protokoll mit `column: null`. Offene PRs, Karten in „Fertig“,
PR-Karten aus anderen Repos und archivierte PR-Karten bleiben unberührt. Labels und die
`cg`-Ausnahme gelten nur für Issue-Karten; deren Verhalten ändert sich dadurch nicht. Protokoll: `board:moved-pr`, im
Probelauf `board:would-move-pr`, jeweils mit `repo`, `pr` (PR-Nummer), `itemId`, `column` (bisherige Spalte) und `state`
(`MERGED` oder `CLOSED`). Fehler beim Verschieben stehen als `board:move-pr-error` im Log.

- **Keine Nebenwirkung.** Der Abgleich schreibt keinen Kommentar, ändert kein Label, keine Spalte einer Issue-Karte und
  nichts an Issues oder PRs, startet keinen Job und zählt nie als Antwort oder Anstoß. Die einzige Spaltenänderung ist das
  Verschieben erledigter PR-Karten auf „Fertig“.
- **Obergrenze.** Höchstens 10 Änderungen (Archivieren und PR-Karten verschieben zusammen) je Abgleich. Ist sie
  erreicht, steht `board:archive-limit` im Log; die übrigen Karten folgen im nächsten Abgleich (eine Stunde später). Der
  Probelauf protokolliert alle betroffenen Karten.
- **Drosselung.** Meldet GitHub ein Rate-Limit oder eine Drosselung (auch sekundär), bricht der Abgleich sofort ab
  (`board:archive-error` bzw. `board:move-pr-error` mit `throttled: true`). Der nächste Versuch folgt im nächsten
  Abgleich.
- **Protokoll.** Je archivierter Karte `board:archived`, im Probelauf `board:would-archive`, jeweils mit `repo`, `issue`,
  `itemId` (Item-ID der Karte, für die Wiederherstellung), `column` (letzte Spalte) und `reason`.
  Fehler (Board nicht lesbar, Archivieren abgelehnt) stehen als `board:archive-error` im Log; der Durchlauf läuft weiter,
  der nächste Versuch folgt nach einer Stunde.
- **Vergessen.** Nach dem Archivieren verwirft der Runner die Karte im Board-Zwischenspeicher und den gemerkten
  Wartegrund in `wait-reasons.json`. Taucht das Ticket wieder auf, wird seine Karte neu synchronisiert.

**Automatisch wiederherstellen.** Bekommt ein Ticket mit archivierter Karte wieder das Label `factory` und ist offen,
holt der Runner die Karte beim nächsten Board-Abgleich des Issues zurück, bevor er Spalte und Schritt setzt; sie steht dann
in der Spalte, die zum aktuellen Status passt. Weil nicht belegt ist, dass `gh project item-add` eine archivierte Karte
zurückholt (es liefert die bestehende Item-ID), fragt der Runner nach jedem `item-add` den Archiv-Zustand der Karte per
Lese-Abfrage ab und ruft nur bei einer archivierten Karte `unarchiveProjectV2Item` auf. `item-add` läuft nur, wenn die Karte
nicht im Board-Zwischenspeicher liegt (erster Abgleich, nach einem Neustart, nach dem Archivieren); nicht archivierte
Karten kosten keinen zusätzlichen Schreibaufruf. Es entsteht keine zweite Karte, am Issue ändert sich nichts.
Protokoll: `board:unarchived` mit `repo` und `issue`; Fehler als `board:unarchive-error`. Der Durchlauf läuft dann weiter,
die Spalte wird trotzdem gesetzt, und der nächste Durchlauf versucht es erneut.

**Grenze: von Hand archivierte Karten.** Archiviert jemand eine Karte von Hand, während sie noch im
Board-Zwischenspeicher des Runners liegt (das Ticket ist offen und trägt `factory`), bemerkt der Runner das nicht: Er
prüft den Archiv-Zustand nur nach `item-add`, und das läuft für gemerkte Karten nicht. Er setzt Spalte und Schritt
weiter auf der archivierten Karte, sie bleibt archiviert. Zurück kommt sie erst nach einem Neustart des Runners (der
Zwischenspeicher liegt nur im Speicher) oder nachdem der Runner sie selbst archiviert und dabei vergessen hat (Ticket
schließen oder Label entfernen, nächster stündlicher Abgleich, dann wieder öffnen bzw. labeln). Schneller geht es von
Hand, siehe unten.

**Karte von Hand wiederherstellen:** Die Item-ID steht im Log beim Eintrag `board:archived` (`itemId`). Per CLI:
`gh project item-archive <Board-Nummer> --owner <Besitzer> --id <itemId> --undo`, z. B.
`gh project item-archive 1 --owner DEIN-GITHUB-NAME --id PVTI_… --undo`. Im Browser: im Projekt oben rechts im Menü (`…`)
„Archived items“ öffnen, die Karte suchen und „Restore“ wählen. Alternativ per GraphQL: `gh api graphql -f query='mutation { unarchiveProjectV2Item(input: {projectId: "<Projekt-ID>",
itemId: "<Item-ID>"}) { item { id } } }'`. Ein geschlossenes oder entlabeltes Ticket archiviert der nächste Abgleich
wieder; erst das Issue öffnen bzw. das Label `factory` setzen.

## Start- und Rückwegkonfiguration

Die Limits stehen in `/etc/software-factory/config.json` (Felder siehe
[Server-Anleitung, Abschnitt 12](hostinger-vps-setup.md#12-einstellungen)). Der Runner liest die Datei in jedem
Durchlauf neu; eine Änderung wirkt spätestens nach einem Abfrageintervall (`pollSeconds`), auch ohne Neustart.

### Aktuelle Werte (produktiv und in `factory.config.example.json`)

| Feld                 | Wert          | Wirkung |
|----------------------|---------------|---------|
| `maxParallel`        | `2`           | Höchstens zwei Agent-Läufe gleichzeitig über alle Repos, Improve eingeschlossen. |
| `maxParallelPerRepo` | nicht gesetzt | Kein eigenes Projektlimit; ein einzelnes Repo darf beide Plätze nutzen. Die Plätze werden trotzdem reihum vergeben. |
| `containerCpus`      | nicht gesetzt | Keine CPU-Grenze je Container (siehe „CPU-Grenze je Container“). |

Diese Werte bleiben, bis die Aktivierungsbedingung unten erfüllt ist.

### Zielprofil 8 / 2

```json
{ "maxParallel": 8, "maxParallelPerRepo": 2 }
```

Bis zu acht Läufe gleichzeitig, höchstens zwei je Repository. Der Planer ist dafür getestet (`runner/scheduler.test.ts`,
„Zielprofil 8 global / 2 je Repo“). **Das Zielprofil ist ein Ziel, keine Freigabe.** Es ist nicht voreingestellt und
darf erst gesetzt werden, wenn beides vorliegt:

1. **Belastungsnachweis auf dem echten Host:** Der Testplan in [docs/belastungsbericht.md](belastungsbericht.md),
   Abschnitt 6, ist für die Zielstufe gelaufen und die Stufe gilt nach diesem Plan tragfähig (alle Container erfolgreich,
   keine OOM-Kills und kein Abbruchkriterium). Die Messung auf dem Mac Studio und der Colima-VM `factory`
   steht aus; produktiv bleibt es bei zwei Plätzen.
2. **Ausdrückliche Freigabe durch den Betreiber,** schriftlich festgehalten (z. B. als Kommentar am Issue oder in den
   Betriebsnotizen) mit Host, gemessener Stufe und Datum.

Erhöhung schrittweise: zuerst `maxParallelPerRepo: 2` bei `maxParallel: 2` (ändert nur die Verteilung), dann
`maxParallel` 3 → 4 → … bis höchstens zur nachgewiesenen Stufe. Nach jedem Schritt mehrere Tage `factory-stats`, macOS-Speicherdruck und VM-Reserve bzw. OOM-Zähler beobachten.

**Anbieter und Budgets:** Die Limits regeln nur, wie viele Container gleichzeitig laufen. Planer und Limits wählen
keinen Anbieter, wechseln ihn nicht und erhöhen keine Anbieterbudgets oder -limits (Nachweis:
`runner/scheduler.test.ts`, „Anbieter bleiben unberührt …“ und „Planer hängt an keinem Anbieter-, Budget- oder
Limitmodul …“). Mehr Plätze verbrauchen aber schneller das Kontingent des jeweiligen Abos bzw. API-Schlüssels; das
vor einer Erhöhung prüfen.

### CPU-Grenze je Container

Jeder Platz ist ein eigener Job-Container. Ohne Grenze sieht jeder Container alle Kerne des Hosts bzw. der Docker-VM
(`nproc` = alle Kerne, `cpu.max` unbegrenzt, siehe [docs/belastungsbericht.md](belastungsbericht.md)). Testläufe
richten ihre Worker danach aus; bei vielen belegten Plätzen laufen dann weit mehr Worker als Kerne.

Das optionale Feld `containerCpus` begrenzt jeden Agent- und Improve-Container (gleiche Grenzen, `agentLimits` in
`runner/main.ts`):

```json
{ "containerCpus": 1 }
```

- **Gesetzt** (Zahl von `0.01` bis zur CPU-Zahl des Docker-Hosts, Kommazahl mit höchstens 9 Nachkommastellen wie bei `docker run --cpus`): Der Runner startet den Container mit
  `--cpus <wert>` und gibt ihm den Wert als Umgebungsvariable `FACTORY_CPUS=<wert>` mit. `factory-verify` leitet
  daraus die Zahl der Test-Worker ab, statt sie aus cgroup-Dateien zu raten (siehe „Worker-Grenze in factory-verify“).
- **Nicht gesetzt:** keine CPU-Grenze und keine Variable, `docker run` wie bisher. Die Factory setzt keine Vorgabe,
  das entscheidet der Betreiber.
- **Ungültig** (0, negativ, keine Zahl, unter `0.01`, über der CPU-Zahl des Docker-Hosts bzw. der VM oder mehr als
  9 Nachkommastellen wie `2.6666666666666665` aus `8/3`): wird nie als Grenze verwendet; der Runner meldet ihn beim
  Laden der Config im Log (`config:warning`), die Container laufen dann ohne Grenze. Docker selbst lehnt `--cpus`
  außerhalb dieses Bereichs und mit mehr als 9 Nachkommastellen ab („value is too precise“); ohne die Prüfung scheiterte jeder Job- und
  Improve-Start mit `job:start-failed`. Die CPU-Zahl liest der Runner einmal beim Start mit
  `docker info --format '{{.NCPU}}'`. Ist sie nicht lesbar (`runner:warning`), ist der Bereich nicht prüfbar und
  die Grenze bleibt ebenfalls aus (`config:warning`).
- **Empfehlung:** **aus** (nicht gesetzt), bis ein Nachweislauf am Host zeigt, dass die Grenze hilft (siehe unten).
  Danach `1`, solange ein Repo `fileParallelism: false` hat (z. B. entscheidungs-eingang); größere Werte bringen
  solchen Repos keine Vitest-Worker, weil `factory-verify` die Worker-Zahl nie erhöht. `--cpus` ist eine Zeitquote:
  Ein Container darf kurzzeitig auf allen Kernen laufen, im Mittel aber nur den zugeteilten Anteil verbrauchen.
- **Kein `--cpuset-cpus`:** Feste Kernzuordnung würde bei 8 Plätzen auf 8 Kernen (plus Vorschau und Runner) Kerne
  überlappen lassen und freie Kerne nicht nutzen. Die Grenze ist nur ein zusätzliches Mittel; das Hauptmittel ist der
  ausdrückliche Worker-Wert in `factory-verify`.

Die Zahl der Plätze (`maxParallel`) regelt diese Grenze nicht; sie bleibt wie oben beschrieben.

### Worker-Grenze in factory-verify

`factory-verify` (`image/bin/factory-verify`) setzt für jeden Pflicht-Check einen ausdrücklichen Worker-Wert in die
Umgebung. Die Befehle aus `.factory/setup.json` und die Configs im Zielrepo bleiben unverändert, ebenso die Checks und
die Exit-Logik. Messgrundlage: [docs/test-parallelitaet.md](test-parallelitaet.md).

**So entsteht der Wert:**

1. Zugeteilte CPUs `Z`, erste passende Quelle gilt:
   - `FACTORY_CPUS` (vom Runner bei gesetztem `containerCpus`), wenn es eine positive Zahl ist. Quelle `FACTORY_CPUS`.
   - sonst die cgroup-v2-Quote aus `/sys/fs/cgroup/cpu.max` (`quote / periode`), wenn dort nicht `max` steht. Quelle `cgroup`.
   - sonst die sichtbaren CPUs (`nproc`). Quelle `sichtbar`.

   `Z` wird abgerundet und ist mindestens `1`.
2. **Nur wenn die Variable deckelt:** Bei einer Zuteilung (Quelle `FACTORY_CPUS` oder `cgroup`) mit `Z < 3` setzt
   `factory-verify` `VITEST_MAX_WORKERS = 1` (das ist `max(1, Z − 1)`, Vitests eigene Vorgabe, und kleiner geht es
   nicht). Ab `Z = 3` wäre der Wert `≥ 2` und könnte die Parallelität eines Repos mit `fileParallelism: false`
   **erhöhen**; dann wird die Variable nicht gesetzt (Meldung „würde nicht deckeln, Repo-Config gilt“).
   Bei Quelle `sichtbar` (keine Zuteilung) wird `Z` nur ermittelt und gemeldet, die Variable ebenfalls **nicht**
   gesetzt. In beiden Fällen gilt die Vitest-Config des Zielrepos wie vor #135 (z. B. `fileParallelism: false` → 1 Worker).
3. **Playwright:** Es gibt keine Umgebungsvariable für die Worker-Zahl (nur `--workers` bzw. `workers` in der Config).
   `factory-verify` setzt deshalb nichts für Playwright und schreibt den Befehl nicht um; es gilt die Config des
   Zielrepos (ohne Angabe `50%` von `os.cpus().length`, die `--cpus`-Quote wird dabei nicht beachtet). Die
   CPU-Grenze `containerCpus` bremst Playwright und Browser trotzdem, weil sie den ganzen Prozessbaum begrenzt.

**Nachvollziehbar:** `factory-verify` gibt vor den Checks eine Zeile aus, z. B.
`CPUs: 1 (Quelle: FACTORY_CPUS) · VITEST_MAX_WORKERS=1 (abgeleitet) · Playwright: keine Umgebungsvariable, Repo-Config gilt`.
Ohne Zuteilung lautet sie z. B.
`CPUs: 8 (Quelle: sichtbar) · VITEST_MAX_WORKERS nicht gesetzt (keine CPU-Zuteilung, Repo-Config gilt) · Playwright: …`,
bei `Z = 4` `CPUs: 4 (Quelle: FACTORY_CPUS) · VITEST_MAX_WORKERS nicht gesetzt (würde nicht deckeln, Repo-Config gilt) · …`.
Dasselbe steht unter „Parallelität“ in `verify.md` und als Feld `parallelitaet` in `verify.json`:

```json
"parallelitaet": { "cpus": 1, "cpuQuelle": "FACTORY_CPUS", "vitestMaxWorkers": 1, "vitestQuelle": "abgeleitet",
                   "playwright": "keine Umgebungsvariable, Repo-Config gilt" }
```

`vitestMaxWorkers` ist der Wert, wie ihn die Checks sehen: eine Zahl, wenn er numerisch ist, ein vorgegebener
nicht-numerischer Wert (z. B. `"50%"`) bleibt Text, `null` heißt nicht gesetzt. `vitestQuelle` ist `abgeleitet`,
`vorgegeben` oder `nicht-gesetzt`.
Der Runner wertet nur `sha`, `ok` und `results` aus; das neue Feld ändert an der Abnahme nichts.

**Warum nur `1`:** `VITEST_MAX_WORKERS` **ersetzt** die Worker-Zahl von Vitest, es deckelt sie nicht.
Es überschreibt auch `fileParallelism: false` eines Repos (gemessen: mit `VITEST_MAX_WORKERS=4` liefen 4 Forks
gleichzeitig, siehe Messbericht Abschnitt 6). Ein Wert `≥ 2` kann die Parallelität darum erhöhen statt senken, und
`factory-verify` kann die Repo-Config nicht verlässlich lesen. Deshalb setzt es nur den Wert `1`, der nie erhöht. Folgen:

- Mit `containerCpus: 1` oder `2` ist der Wert `1`. Repos mit sequenziellem Lauf bleiben bei 1, es wird nichts erhöht.
- **Ohne CPU-Grenze** (kein `containerCpus`, keine cgroup-Quote) oder mit `Z ≥ 3` setzt `factory-verify` die Variable
  nicht; jedes Repo läuft mit seiner eigenen Config wie vor #135. Frühere Stände von #135 setzten hier `Z − 1`
  (z. B. 7 Worker bei 8 Kernen, 3 bei `containerCpus: 4`) und machten Repos mit `fileParallelism: false` parallel;
  das ist behoben (#130, Test „erhöht die Parallelität nie“).
- **In entscheidungs-eingang senkt die Variable nichts:** Das Repo läuft schon heute mit 1 Vitest-Worker
  (`fileParallelism: false`) und 1 Playwright-Worker. Mit `FACTORY_CPUS=1` bleibt es bei 1 (vorher 1, nachher 1).

**Übersteuern:** Ist `VITEST_MAX_WORKERS` beim Aufruf schon gesetzt (nicht leer), lässt `factory-verify` den Wert
unverändert und meldet die Quelle `vorgegeben`, z. B. `VITEST_MAX_WORKERS=1 factory-verify`. Für alle Läufe setzt der
Betreiber die Grenze über `containerCpus` (wirkt auf `Z`). Ein vorgegebener Wert gilt auch ohne Zuteilung. Die Pfade der Quellen lassen sich für Tests übersteuern:
`FACTORY_CGROUP_CPU_MAX` (Datei statt `/sys/fs/cgroup/cpu.max`) und `FACTORY_SICHTBARE_CPUS` (Zahl statt `nproc`).
Tests: `runner/main.test.ts`, Abschnitt „factory-verify“.

### Plätze, CPUs je Container und Test-Worker

Die drei Größen hängen in einer Kette zusammen; der Betreiber stellt nur die ersten beiden ein:

| Größe | Eingestellt über | Wirkung |
|---|---|---|
| Plätze | `maxParallel` (Entscheidung: **8**, außerhalb dieses Abschnitts) | so viele Job-Container laufen gleichzeitig |
| CPUs je Container `Z` | `containerCpus` → `docker run --cpus Z` und `FACTORY_CPUS=Z` | Zeitquote für den ganzen Prozessbaum (Tests, Browser, Build, Agent) |
| Vitest-Worker | `factory-verify`, nur bei Zuteilung mit `⌊Z⌋ < 3`: `VITEST_MAX_WORKERS = 1`; sonst nicht gesetzt (Repo-Config), nie erhöht | gleichzeitige Test-Forks je Container |
| Playwright-Worker | Config des Zielrepos (keine Variable) | unverändert; gebremst nur über die CPU-Quote |

**Empfohlene Werte:**

| Profil | `containerCpus` | `VITEST_MAX_WORKERS` | Playwright |
|---|---|---|---|
| heute, bis zum Nachweislauf am Host | **aus** (nicht gesetzt) | nicht gesetzt, Repo-Config (entscheidungs-eingang: 1) | Repo-Config |
| nach erfolgreichem Nachweislauf, solange ein Repo `fileParallelism: false` hat | `1` | `1` | Repo-Config (entscheidungs-eingang: `workers: 1`) |
| `containerCpus` ≥ 3 | nicht empfohlen, solange ein Repo `fileParallelism: false` hat | nicht gesetzt, Repo-Config | Repo-Config |

Gemessen in [docs/test-parallelitaet.md, Abschnitt 8](test-parallelitaet.md#8-nachher-factory-verify-mit-worker-grenze-136):
Ein **einzelner** Lauf mit `FACTORY_CPUS=1` lief auf entscheidungs-eingang mit 1 Vitest-Worker und ohne
Zeitüberschreitung. Das allein belegt keine Wirkung:

- **In entscheidungs-eingang ändert `FACTORY_CPUS=1` die Worker-Zahl nicht** (vorher 1, nachher 1); das Repo läuft
  schon mit `fileParallelism: false`. Die Worker-Grenze kann dort nichts senken.
- **Sechs gleichzeitige Läufe** mit `FACTORY_CPUS=1` hatten zusammen **43 Zeitüberschreitungen** (9/7/5/8/7/7,
  [test-parallelitaet.md, Abschnitt 9](test-parallelitaet.md#9-nachweislauf-bei-mindestens-6-belegten-plätzen-betreiber-anleitung)).
  Die Ursache der Zeitüberschreitungen ist mit diesem PR also **nicht** behoben.
- **Ob `--cpus` unter Vollbelegung hilft, ist offen.** Nur die CPU-Quote bremst Browser, Build und Agent; ob das
  reicht, klärt erst der Nachweislauf am Host. Ebenfalls nicht gemessen: ob `--cpus` allein Jobs an
  `jobTimeoutMinutes` drückt. Bis dahin bleibt `containerCpus` aus.

Der dort ebenfalls gemessene Lauf ohne CPU-Grenze (7 Worker trotz `fileParallelism: false`, 14 Zeitüberschreitungen)
zeigt den Stand **vor** der Korrektur; seither setzt `factory-verify` ohne Zuteilung und ab `Z = 3` keine Variable.

Der Nachweislauf bei mindestens 6 belegten Plätzen ist aus einem Bau-Lauf nicht herstellbar (kein Docker im
Job-Container, Belegung steuert der Runner). Begründung, Annäherung und die **Betreiber-Anleitung** mit Kommandos
stehen in [docs/test-parallelitaet.md, Abschnitt 9](test-parallelitaet.md#9-nachweislauf-bei-mindestens-6-belegten-plätzen-betreiber-anleitung).
Die Begrenzung hebt keine Testzeitgrenze an, überspringt keine Tests und schwächt keinen Pflicht-Check ab; sie setzt
nur `--cpus` und eine Umgebungsvariable.

### Rückweg

1. In `/etc/software-factory/config.json` `maxParallel` wieder auf `2` setzen und `maxParallelPerRepo` entfernen
   (oder auf den vorherigen Wert setzen).
2. Nichts weiter nötig: Der nächste Durchlauf liest die Datei neu. Ein `systemctl restart software-factory` ist
   unschädlich, falls gewünscht; laufende Job-Container überleben ihn und werden über `docker ps` wieder gezählt.
3. Im Log prüfen: `plan:result`-Einträge zeigen wartende Aufträge mit `global-limit` bzw. `repo-limit`, bis die Zahl der
   laufenden Jobs unter das neue Limit gefallen ist.

### Verhalten beim Senken im laufenden Betrieb

- **Laufende Jobs werden nie wegen eines Limits abgebrochen.** Sie laufen bis zu ihrem normalen Ende (oder
  `jobTimeoutMinutes`).
- Solange mehr Jobs laufen als das neue Limit erlaubt, startet **nichts Neues**, auch kein Improve. Erst wenn die Zahl
  der laufenden Jobs unter das neue globale bzw. Projektlimit fällt, werden wieder Plätze vergeben (Test „Gesenkte
  Limits …“ in `runner/scheduler.test.ts`).
- Wartende Aufträge zeigen in dieser Zeit `global-limit` bzw. `repo-limit` im Log und als Board-Schritt
  (siehe „Wartegründe“). Ihre Wartezeit läuft weiter, die Reihenfolge nach der Senkung folgt der normalen Alterung.
- Beim Senken von 8 auf 2 kann es also bis zu einer Joblaufzeit (typisch 20–90 Minuten, höchstens
  `jobTimeoutMinutes`) dauern, bis tatsächlich nur noch 2 Läufe aktiv sind. Ist das zu lang (z. B. bei Speicherdruck),
  einzelne Läufe von Hand stoppen (`docker stop sf-…`). Der Runner wertet sie dann wie einen mit Fehler beendeten Lauf
  aus (`factory:failed`); weiter geht es wie nach jedem Fehler mit einem Kommentar mit der eigenen Zeile `factory-retry`, sobald wieder Platz frei
  ist. Deshalb nur im Notfall.

### Startzeile `runner:started`

Beim Start schreibt der Runner genau einmal (nicht in jedem Takt) die Zeile `runner:started` ins Log. Neben Login, Repos
und `maxParallel` stehen dort diese Felder (Zusammenstellung in `runner/startinfo.ts`):

- `codeCommit`: die volle Commit-SHA des Checkouts, in dem der Runner-Code liegt (nicht das Arbeitsverzeichnis),
  gelesen nur lesend mit `git --no-optional-locks rev-parse HEAD`, ohne `git fetch` und ohne Vergleich mit `origin/main`.
- `codeDirty`: `true`, wenn `git --no-optional-locks status --porcelain` in diesem Checkout Änderungen zeigt, sonst
  `false`. Auch unverfolgte neue Dateien zählen als Änderung. Ausgenommen sind nur die Betriebsordner des Runners
  `.local/`, `config/` und `data/` an der Repo-Wurzel (in `.gitignore`), alles andere Unverfolgte zählt weiter.
  Beide Aufrufe laufen in der Repo-Wurzel (echter Pfad, Symlinks aufgelöst) mit `-c safe.directory=<Repo-Wurzel>`: genau
  dieser eine Pfad, nur für den Aufruf, ohne `git config`. So bleiben die Werte lesbar, wenn der Runner als root läuft
  und der Checkout einem anderen Nutzer gehört.
- `codeInfoError`: nur vorhanden, wenn die git-Abfrage scheitert (kein git, kein Repo, fremder Besitzer trotz
  safe.directory); dann stehen `codeCommit` und `codeDirty` auf `null`, der Grund ist eine kurze Zeile ohne Pfade, URLs
  und Zugangsdaten (gemeinsame Schwärzungsmuster aus `runner/protocol.ts`), und der Runner startet trotzdem.
- `imageId`: die Image-ID des Job-Images `image` aus der Config, wie sie `docker image inspect --format '{{.Id}}'` beim
  Start einmal liefert.
- `imageInfoError`: nur vorhanden, wenn die Docker-Abfrage scheitert; dann steht `imageId` auf `null`, der Grund ist eine
  kurze Zeile ohne Pfade und Zugangsdaten, und der Runner startet trotzdem. Hinweis: Schon vorher im Start liest der
  Runner die Container-UID mit `docker run … <image> id -u` und braucht dafür das Image. Fehlt es ganz, bricht der Start
  dort ab, bevor `imageInfoError` erscheinen kann.
- `maxParallelPerRepo`: das beim Start geltende Projektlimit aus der Config, `null`, wenn es nicht gesetzt ist.
- `imageRevision`: das Label `org.opencontainers.image.revision` des Job-Images, also der Commit, aus dem es gebaut
  wurde (Bau mit `--build-arg FACTORY_REVISION=$(git rev-parse HEAD)`, ohne Argument steht `unbekannt`). Gelesen in
  derselben `docker image inspect`-Abfrage wie `imageId`; `null`, wenn das Image oder das Label nicht lesbar ist.

Sind `codeCommit` und `imageRevision` beide bekannt und verschieden, folgt direkt danach eine Zeile `runner:warning` mit
`codeCommit`, `imageRevision` und dem Satz „Job-Image stammt aus einem anderen Stand als der Runner-Code“. Der Runner
startet trotzdem normal; die Abhilfe ist ein neuer Image-Bau aus dem geladenen Stand (z. B. `factory-rollout`). Bei
`unbekannt`, leerem Label oder `null` gibt es keine Warnung.
