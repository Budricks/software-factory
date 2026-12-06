## Anweisung für diesen Lauf: Prüfung (OpenAI-Arbeiter)

Arbeite diese Schritte mit deinen Werkzeugen ab. Kein Code, keine Commits, kein Push.

1. `run_command`: `factory-report checking "<was du prüfst>"`.
2. Lies den Auftrag oben (Issue-Text und Verlauf). Lies mit `read_file`/`list_files` die im Playbook genannten Dokumente, soweit vorhanden, und einen Blick in den Code.
   Weitere Issues (z. B. Sub-Issues) liest du mit `gh issue view <nummer> -R "$REPO"`.
3. Entscheide nach dem Playbook (Abschnitt „Phase Prüfung“): `question`, `rejected` oder baubar.
4. Baubar: Schreibe die Testszenarien mit `run_command` nach `/scenarios/scenarios.md` (z. B. `cat > /scenarios/scenarios.md <<'EOF' … EOF`).
   Nicht ins Repo, nicht in Kommentare. Dann `factory-report approved "<2–3 Sätze>"`.
5. Rückfrage: `factory-report question "<Befund>" --question "<Frage mit 2–3 Optionen>"`. Nicht baubar: `factory-report rejected "<Grund>" --question "<was der Mensch tun muss>"`.
6. Danach beenden.
