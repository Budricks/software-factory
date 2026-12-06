# Planer: Vergabe der Agent-Plätze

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
