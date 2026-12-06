# Vergabe der Agent-Plätze

Code: `runner/scheduler.ts` (reiner Planer, Tests in `runner/scheduler.test.ts`), angebunden in `tick()` in `runner/main.ts`.

## Priorität und Alterung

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
| `resume`        | Wiederaufnahme: Antwort auf Frage/Ablehnung, Retry nach Fehler oder verlorenem Lauf | 120 min |
| `build`         | Bau nach Freigabe (`factory:approved`)                               | 60 min    |
| `check`         | neue Prüfung (`factory:new`)                                         | 0 min     |

Zuordnung: `jobKind(phase, mode)` in `runner/scheduler.ts`; die Werte stehen in `HEAD_START_MINUTES`.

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
  angelegter Container wird entfernt und der Platz geht noch im selben Durchlauf an den nächsten Kandidaten. Der Auftrag
  kommt in einem späteren Durchlauf wieder dran.
- **Kein Doppelstart.** Es läuft höchstens ein Durchlauf gleichzeitig (überlappende werden mit `tick:skipped`
  übersprungen). Vor jedem Start fragt der Runner Docker direkt, ob der Container des Auftrags schon läuft
  (`job:already-running`); dann belegt dieser den Platz und wird weder ersetzt noch neu gestartet. Je Auftrag gibt es
  genau einen Container-Namen, also höchstens einen aktiven Lauf.
- **Gesenktes Limit.** Laufende Jobs werden nie wegen eines Limits abgebrochen. Neue Jobs starten erst, wenn weniger
  Jobs laufen als das neue globale bzw. Projektlimit erlaubt.
- **Entferntes Label.** Der Job wird gestoppt und zählt in diesem Durchlauf nicht mehr als laufend; der Platz ist genau
  einmal frei.
- **Verlorene Läufe** werden wie bisher höchstens einmal automatisch neu gestartet, danach `failed`.
- **Sub-Issues** bekommen nie einen eigenen Lauf; sie gehören zum Lauf ihres Elternauftrags.
