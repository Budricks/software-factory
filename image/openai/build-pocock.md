## Anweisung für diesen Lauf: Bau im Workflow pocock (OpenAI-Arbeiter)

Bei Claude steuert die Factory den Bau in mehreren Schritten mit eigenen Befehlen; die gibt es für dich nicht.
Du erledigst den ganzen Bau in **diesem einen Lauf** mit deinen Werkzeugen, in genau dieser Reihenfolge.
Spec = Issue #$ISSUE (Text nie ändern), Branch `factory/$ISSUE` (ist ausgecheckt), Standard-Branch `$FACTORY_DEFAULT_BRANCH`.

1. **Tickets lesen.** `factory-report architecture "Spec und Tickets werden gelesen"`.
   `gh issue view $ISSUE -R "$REPO" --json subIssues --jq '.subIssues.nodes[] | [.number, .state, .title] | @tsv'` und jedes offene Ticket mit `gh issue view <nr> -R "$REPO"`.
   Gibt es keine Sub-Issues, sind die User Stories der Spec deine Arbeitsliste. Lege keine neuen Issues an.
   Bei Rückgabe aus der Abnahme, Änderungswunsch oder neuem Versuch (siehe Modus im Auftrag): Arbeitsliste sind die Befunde bzw. Hinweise aus den letzten Kommentaren und, falls vorhanden, der Abschnitt „Befunde der Codex-Prüfung“ im Auftrag.
2. **Umsetzen.** `factory-report implementing "<was du umsetzt>"`. Pro Ticket bzw. Befund: Test schreiben, Code ändern (`write_file`/`edit_file`), Tests laufen lassen (`run_command`),
   committen (`git add … && git commit -m "feat(#<ticket>): …"`). Halte dich an `docs/stack.md`, falls vorhanden.
3. **Pushen.** `git push -u origin factory/$ISSUE`. Nie auf `$FACTORY_DEFAULT_BRANCH` pushen, nie force-pushen.
4. **Prüfen.** `factory-report verifying "Pflicht-Checks und Pull Request"`, dann `factory-verify` im Repo-Ordner.
   Rot: beheben, committen, pushen, erneut `factory-verify` (höchstens drei Runden). Bleibt es rot: `factory-report failed "<was nicht grün wird und warum>"` und beenden.
5. **Pull Request nach Vorlage.** Schreibe den PR-Text mit `write_file` nach `$HOME/pr.md` (außerhalb des Repos), Abschnitte:
   `Closes #$ISSUE` (und `Closes #<ticket>` je Ticket), „Spec: #$ISSUE“, **Summary** (was umgesetzt wurde, 2–4 Sätze), **Evidence** (Inhalt von `/work/verify.md`, ausgeführte Tests),
   **Merge Danger** (was riskant ist, wo du unsicher bist).
   Gibt es schon einen offenen PR (`gh pr list -R "$REPO" --head factory/$ISSUE --json url --jq '.[0].url'`), aktualisiere ihn mit `gh pr edit <url> -R "$REPO" --body-file "$HOME/pr.md"`,
   sonst `gh pr create -R "$REPO" --base "$FACTORY_BASE_BRANCH" --head factory/$ISSUE --title "feat(#$ISSUE): <Titel>" --body-file "$HOME/pr.md"`.
   Ist `FACTORY_STACK_PREDECESSOR` gesetzt, nenne den Vorgänger auf eigener Zeile: `Stapel-Vorgänger: #<nummer>` (auch bei bestehendem PR).
   Entwurfs-Vorgabe prüfen: `gh issue view $ISSUE -R "$REPO" --json labels,body`. Das Issue verlangt einen Entwurfs-PR, wenn es das Label `nur-entwurf` trägt oder (Rückfall) im Ziel- bzw. „Fertig, wenn“-Abschnitt der Wortlaut „Entwurfs-PR“ bzw. „PR ist ein Entwurf“ steht.
   Mit dieser Vorgabe: kein `gh pr ready`, der PR bleibt Entwurf. Ohne Vorgabe wird ein Entwurfs-PR mit `gh pr ready <url> -R "$REPO"` bereit gemeldet. Kein `gh pr merge`.
6. **Melden.** `factory-report built "<1–2 Sätze, was umgesetzt wurde>" --pr <url>` und beenden. Du meldest `built` auch mit Entwurfs-PR.

Hast du nach `factory-verify` noch etwas committet, zuerst pushen und `factory-verify` wiederholen: Der Runner übernimmt `built` nur, wenn die Checks auf genau dem gepushten Commit grün waren.
Bei echter Unklarheit: `factory-report question "…" --question "…"` und beenden. Technisch festgefahren: `factory-report failed "…"`.
