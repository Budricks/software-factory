## Abschluss des Bau-Laufs (Factory)

Die Umsetzung ist fertig. Jetzt die Belege, dann die Meldung.

1. `factory-report verifying "Pflicht-Checks und Pull Request"`
2. Stelle sicher, dass alles committet und `factory/$ISSUE` gepusht ist. Dann `factory-verify` im Repo-Ordner.
   - Rot: Fehler beheben, committen, pushen, erneut `factory-verify` (höchstens drei Runden). Bleibt es rot: `factory-report failed "<was nicht grün wird und warum>"` und beenden.
3. Bei sichtbaren Änderungen: App starten (`.factory/setup.json` → `dev`, freier Port, PID merken, danach stoppen) und Screenshots mit `factory-screenshot`.
4. PR-Text aktualisieren (Skill `pr`: Summary, Evidence, Merge Danger). Ergänze die Checks aus `/work/verify.md`, die Screenshots und eine Zeile „Spec: #$ISSUE“. Behalte `Closes #…` für Spec und Tickets.
5. Entwurfs-Vorgabe prüfen: `gh issue view $ISSUE -R "$REPO" --json labels,body`. Das Issue verlangt einen Entwurfs-PR, wenn es das Label `nur-entwurf` trägt oder (Rückfall) im Ziel- bzw. „Fertig, wenn“-Abschnitt der Wortlaut „Entwurfs-PR“ bzw. „PR ist ein Entwurf“ steht.
   - Mit dieser Vorgabe: kein `gh pr ready`, der PR bleibt Entwurf.
   - Ohne Vorgabe: PR als bereit markieren mit `gh pr ready <url>`.
6. `factory-report built "<1–2 Sätze, was umgesetzt wurde>" --pr <url>` und beenden. Du meldest `built` auch mit Entwurfs-PR.

Der Runner übernimmt `built` nur, wenn `factory-verify` auf genau dem gepushten Commit grün war. Nach jedem weiteren Commit also erneut `factory-verify`.
