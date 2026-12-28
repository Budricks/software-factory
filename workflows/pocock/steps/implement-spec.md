## Factory-Modus für /implement-spec (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory. Spec = das Issue oben, Tickets = seine Sub-Issues.

- **Integrations-Branch ist `factory/$ISSUE`.** Er ist bereits ausgecheckt. Lege keinen anderen an. Pushe ihn (`git push -u origin factory/$ISSUE`) nach dem ersten Merge eines Tickets.
- Aktualisiere den vorhandenen offenen PR, falls es einen gibt; sonst öffne einen **Entwurfs-PR** von `factory/$ISSUE` gegen `$FACTORY_BASE_BRANCH` (Umgebungsvariable). Im PR-Text stehen `Closes #$ISSUE` und je Ticket `Closes #<ticket>`. Schreibe den PR-Text nach dem Skill `pr`. Bei Stapelbasis steht `Stapel-Vorgänger: #<nummer>` (Nummer aus dem Auftrag) auf eigener Zeile im PR-Text.
- Gibt es schon einen offenen PR für `factory/$ISSUE`, nutze ihn weiter.
- Arbeite **nur offene Tickets** ab. Bereits erledigte (geschlossene) Tickets nicht erneut umsetzen.
- **Frist:** Prüfe vor jedem neuen Teil-Ticket die Restzeit bis `FACTORY_DEADLINE` (ISO-Zeit in UTC), in Minuten: `echo $(( ($(date -d "$FACTORY_DEADLINE" +%s) - $(date +%s)) / 60 ))`. Bei weniger als 30 Minuten kein neues Teil-Ticket beginnen. Belasse den gepushten Stand, melde `factory-report question "…" --question "…"` mit der Liste der offenen Teil-Tickets und beende. Die Fortsetzung kommt per Kommentar auf demselben Branch `factory/$ISSUE`. Fehlt `FACTORY_DEADLINE`, gilt das bisherige Verhalten (keine Prüfung).
- Halte dich an `docs/stack.md` und die Stack-Regeln unter `/factory/workflows/starter-kit/stacks/`.
- **Nie mergen in den Standard-Branch.** Kein `gh pr merge`, kein Auto-Merge. Merges zwischen Ticket-Branches und dem Integrations-Branch sind erlaubt.
- Den Entwurfs-PR **noch nicht** als bereit markieren. Das macht der Abschluss-Schritt nach den Pflicht-Checks.
- Schließe Tickets nicht von Hand. Sie schließen sich beim Merge des PRs.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden. Technisch festgefahren: `factory-report failed "…"`.
