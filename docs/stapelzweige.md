# Stapelzweige

Eine Folgekarte kann auf dem Kopf eines offenen Vorgänger-PRs bauen, wenn für den Vorgänger kein Job läuft. Die Factory protokolliert Basiszweig und Basis-SHA; der Folge-PR zielt auf den Vorgängerzweig und nennt die Vorgängerkarte. Mehrere offene Vorgänger müssen auf derselben Kette liegen. Der Stapel ist auf drei Karten begrenzt.

## Eine Karte auf einen Vorgänger setzen

Verwende im Kartentext eine Markdown-Überschrift und darunter GitHub-Issue-Nummern **aus demselben Repo**:

```markdown
## Vorgänger
- #42
```

`## Abhängigkeit` funktioniert ebenfalls. Ohne einen solchen Abschnitt verwendet die Factory die nativen GitHub-Abhängigkeiten der Karte („blocked by“). Offene native Abhängigkeiten aus anderen Repos blockieren den Start auch dann, wenn ein Abschnitt vorhanden ist. Freitext wie `Vorgänger: E02, C02` wird nicht ausgewertet; für die OpenClaw-Karten müssten die Kennungen durch die entsprechenden GitHub-Nummern im Abschnitt oder durch native Abhängigkeiten ersetzt werden.

Für einen abweichenden PR-Kopf im selben Repo muss der PR eindeutig zugeordnet sein. Verwende z. B. eine eigene Zeile `Closes #42` im PR-Text, sodass der PR auch in der Timeline auffindbar ist. Bei geschlossenen Karten berücksichtigt die Factory auch GitHubs Zuordnung zum schließenden PR.

## Nach dem Merge

Die Factory prüft für die direkte Folgekarte die Historie und zieht sie höchstens eine Ebene nach. Bei einem Zwischenmerge muss das tatsächliche Ziel eindeutig aus den Abhängigkeiten des Vorgängers hervorgehen. Die Factory startet den Nachzug nur für einen registrierten Folge-Zweig ohne laufenden Job. Git ≥ 2.38 ist auf dem Läufer nötig (`git --version`, für `git merge-tree --write-tree`). Der Fetch holt die vollständige Historie der zwei benötigten Zweige und hat fünf Minuten Zeit. Der Push erfolgt nur als Fast-Forward; die Factory löscht keine Zweige und mergt keinen PR.

Im normalen Ablauf starten nach dem Nachzug Bau und Abnahme der Folgekarte erneut, auch aus `review`. Pausen, Rückfragen, Fehlschläge und Ablehnungen bleiben stehen. Außerdem fallen für einen typischen offenen Vorgänger pro Poll (standardmäßig minütlich) mindestens drei GitHub-Abrufe für PR-Liste, Timeline und Zweigstand an. Lange Timelines, alternative PR-Köpfe und der Nachzug können weitere Abrufe benötigen.

Bei einem Konflikt oder geänderten Ständen nennt die Factory in einer Stapel-Rückfrage den Grund. Nach manueller Klärung antwortet eine berechtigte Person mit `factory-stack-resume` auf einer eigenen Zeile. Diese Bestätigung ersetzt weder `factory-resume` noch `factory-retry` oder die Antwort auf eine fachliche Rückfrage. Wurde die Abhängigkeit geändert oder fehlt der PR, prüfe vor der Bestätigung den Zielstand und ggf. das PR-Ziel. Hat GitHub das Ziel nach „Delete branch“ bereits korrekt umgestellt, prüft die Factory nach Bestätigung noch die Zweighistorie und ändert das PR-Ziel nicht erneut. Ein bereits gepushter Nachzug wird nicht nochmals gepusht. Ist der Push erfolgreich, aber der Zielwechsel scheitert, bleibt der Push stehen. Die Rückfrage nennt PR, bisheriges und geplantes Ziel und die beobachteten Zweigstände.

## Prüftore

Zusätzlich zum Standardzweig prüft die Factory bei Stapelläufen den Kopf des Basiszweigs. Ein gemeinsamer GitHub-Login und ein gemergter PR belegen nicht, dass der Merge von einem Menschen stammt. Ohne eindeutigen Nachweis lässt ein SHA-Wechsel am Standardzweig daher auch einen Stapellauf scheitern. Ein Merge in einen Zwischenzweig ändert den Standardzweig nicht.
