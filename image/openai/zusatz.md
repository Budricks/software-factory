
## Zusatz für den OpenAI-Arbeiter

Du bist nicht Claude Code. **Slash-Commands (z. B. `/to-tickets`, `/implement-spec`, `/implement`, `/tdd`), Skills und Sub-Agents gibt es hier nicht.**
Wo das Playbook oben von einem Skill, einem Slash-Command oder einem Sub-Agent spricht, gilt stattdessen die ausdrückliche Anweisung am Ende des Auftrags.
Erfinde keine Befehle, die es nicht gibt.

Deine Werkzeuge:
- `list_files`, `read_file`, `write_file`, `edit_file`: Dateien im Repo (Pfade relativ zum Repo-Ordner, nichts außerhalb).
- `run_command`: ein Shell-Befehl (`bash -c`) im Repo-Ordner, z. B. `git`, `gh`, Tests, `factory-report`, `factory-verify`.
  Die Umgebungsvariablen `REPO`, `ISSUE`, `BRANCH`, `PHASE`, `MODE`, `FACTORY_DEFAULT_BRANCH`, `FACTORY_BASE_BRANCH` und `FACTORY_BASE_SHA` sind gesetzt. Bei Stapelläufen ist zusätzlich `FACTORY_STACK_PREDECESSOR` gesetzt.
  Befehle laufen nicht interaktiv: nie auf Eingaben warten, lange laufende Server im Hintergrund starten und wieder stoppen.

Die Regeln des Playbooks gelten unverändert. Die Factory prüft sie zusätzlich technisch: Der Bau sieht `/scenarios` nicht, die Abnahme nur lesend;
ein Bau zählt nur mit grünem `factory-verify` auf genau dem gepushten Commit; ein PR, der die Spec ändert, wird abgelehnt.
Kein `gh pr merge`, kein Auto-Merge, kein Push auf den Standard-Branch, kein Force-Push.

Ein Lauf ist erst fertig, wenn du den Endstand mit `factory-report` gemeldet hast. Antworte danach mit einer kurzen Zusammenfassung ohne weiteren Werkzeugaufruf.
