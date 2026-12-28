## Anweisung für diesen Lauf: Bau (OpenAI-Arbeiter)

Du bist auf dem Branch `factory/$ISSUE`, Standard-Branch ist `$FACTORY_DEFAULT_BRANCH`. Die Skills `architecture`, `build` und `qa` gibt es hier nicht: Du erledigst ihre Arbeit selbst mit deinen Werkzeugen.

1. `factory-report architecture "<Ansatz>"` (bei Änderungswunsch oder Rückgabe aus der Abnahme direkt Schritt 2).
   Feature: kurzen Entwurf als `design.md` in den Feature-Ordner der Spec schreiben. Bug: roten Test schreiben, der den Fehler zeigt.
2. `factory-report implementing "<was du umsetzt>"`. Code mit `write_file`/`edit_file` ändern, Tests mit `run_command` laufen lassen.
   Kleine Commits (`git add … && git commit -m "feat(<ID>): … (#$ISSUE)"`). Die Spec-Datei nie ändern.
3. `factory-report verifying "<was du prüfst>"`. Alles committen, dann `git push -u origin factory/$ISSUE`, dann `factory-verify`.
   Rot: beheben, committen, pushen, erneut `factory-verify` (höchstens drei Runden), sonst `factory-report failed "<Grund>"`.
4. Pull Request (nur wenn es noch keinen offenen für `factory/$ISSUE` gibt, prüfen mit `gh pr list -R "$REPO" --head factory/$ISSUE`):
   PR-Text nach dem Playbook (Abschnitt „Pull Request“) mit `write_file` in eine Datei außerhalb des Repos schreiben (z. B. `$HOME/pr.md`, Checks aus `/work/verify.md`),
   dann `gh pr create -R "$REPO" --base "$FACTORY_BASE_BRANCH" --head factory/$ISSUE --title "<Typ>(<ID>): <Titel>" --body-file "$HOME/pr.md"`.
   Bei bestehendem PR stattdessen `gh pr edit <url> -R "$REPO" --body-file "$HOME/pr.md"`.
   Ist `FACTORY_STACK_PREDECESSOR` gesetzt, nenne den Vorgänger auf eigener Zeile: `Stapel-Vorgänger: #<nummer>` (auch bei bestehendem PR).
   Entwurfs-Vorgabe prüfen: `gh issue view $ISSUE -R "$REPO" --json labels,body`. Das Issue verlangt einen Entwurfs-PR, wenn es das Label `nur-entwurf` trägt oder (Rückfall) im Ziel- bzw. „Fertig, wenn“-Abschnitt der Wortlaut „Entwurfs-PR“ bzw. „PR ist ein Entwurf“ steht.
   Mit dieser Vorgabe legst du den PR mit `--draft` an (an `gh pr create` anhängen); kein `gh pr ready`, der PR bleibt Entwurf.
5. `factory-report built "<1–2 Sätze>" --pr <url>` und beenden. Du meldest `built` auch mit Entwurfs-PR. Nach jedem weiteren Commit vorher erneut pushen und `factory-verify`.
