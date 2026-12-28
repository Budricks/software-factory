# Stapelzweige

Eine Folgekarte kann auf dem Kopf eines offenen Vorgänger-PRs bauen, wenn für den Vorgänger kein Job läuft. Die Factory protokolliert Basiszweig und Basis-SHA; der Folge-PR zielt auf den Vorgängerzweig und nennt die Vorgängerkarte. Mehrere offene Vorgänger müssen auf derselben Kette liegen. Der Stapel ist auf drei Karten begrenzt.

## Eine Karte auf einen Vorgänger setzen

Verwende im Kartentext eine Markdown-Überschrift und darunter GitHub-Issue-Nummern **aus demselben Repo**:

```markdown
## Vorgänger
- #42
```

`## Abhängigkeit` funktioniert ebenfalls. Nur ein Abschnitt mit mindestens einer lokalen Kartennummer ersetzt die nativen GitHub-Abhängigkeiten desselben Repos („blocked by“). Ein leerer Abschnitt, Kurzkennungen wie `E02, C02` oder ausschließlich fremde Referenzen schalten sie nicht ab. Jede erkannte lokale Nummer im Abschnitt zählt, auch `#42` in „Nicht von #42 abhängig“; schreibe dort daher nur tatsächliche Vorgänger. Offene native Abhängigkeiten aus anderen Repos blockieren den Start unabhängig vom Abschnitt. Freitext wie `Vorgänger: E02, C02` wird nicht ausgewertet; für die OpenClaw-Karten müssten die Kennungen durch die entsprechenden GitHub-Nummern im Abschnitt oder durch native Abhängigkeiten ersetzt werden.

Für einen abweichenden PR-Kopf im selben Repo muss der PR eindeutig zugeordnet sein. Verwende z. B. eine eigene Zeile `Closes #42` im PR-Text, sodass der PR auch in der Timeline auffindbar ist. Bei geschlossenen Karten berücksichtigt die Factory auch GitHubs Zuordnung zum schließenden PR.

## Nach dem Merge

Die Factory prüft für die direkte Folgekarte die Historie und zieht sie höchstens eine Ebene nach. Bei einem Zwischenmerge muss das tatsächliche Ziel eindeutig aus den Abhängigkeiten des Vorgängers hervorgehen. Die Factory startet den Nachzug nur für einen registrierten Folge-Zweig ohne laufenden Job. Git ≥ 2.38 ist auf dem Läufer nötig (`git --version`, für `git merge-tree --write-tree`). Der Fetch holt die vollständige Historie der zwei benötigten Zweige und hat fünf Minuten Zeit. Der Push erfolgt nur als Fast-Forward; die Factory löscht keine Zweige und mergt keinen PR.

Im normalen Ablauf starten nach dem Nachzug Bau und Abnahme der Folgekarte erneut, auch aus `review`. Pausen, Rückfragen, Fehlschläge und Ablehnungen bleiben stehen. Bei der Planung werden gemeinsame Vorgänger pro Repo und Poll nur einmal gelesen; unmittelbar vor einem Stapelstart prüft die Factory die Vorgänger erneut. Ruhende Reviews werden nur bei registrierten Stapeln oder erkannten Abhängigkeiten bis zu fünf Minuten nicht erneut gelesen. Eine sichtbar geänderte Karte wird im nächsten Poll verarbeitet. Bei einem Stapel kann ein Merge oder Push ohne Änderung am Issue daher bis zum nächsten regulären Neuabruf unentdeckt bleiben. Reviews ohne Stapeldatei und ohne Abhängigkeiten werden wie zuvor bei jedem Poll gelesen.

Im lokalen Runner-Nachbau mit 0/1/10 ruhenden Review-Karten mit je eigenem Vorgänger fielen beim Neuabruf 2/7/43 GitHub-CLI-Datenabrufe an, in den Ruhe-Polls danach jeweils 2. Das entspricht bei Minuten-Polls und zehn unveränderten Karten grob 612 CLI-Aufrufen pro Stunde für dieses Repo (vorher 2.580 im selben Nachbau). Das ist keine Messung des GitHub-Kontingents: Einige CLI-Aufrufe nutzen GraphQL; Limits hängen von Zugang und API ab (typisch 5.000 REST-Anfragen pro Stunde für einen authentifizierten Nutzer). Lange Timelines, weitere Repos, aktive Karten und Nachzüge können deutlich mehr Abrufe verursachen.

Bei einem Konflikt oder geänderten Ständen nennt die Factory in einer Stapel-Rückfrage den Grund. Für die automatische Fortsetzung muss ein bereits unter `allowedUsers` berechtigtes Konto, das nicht der Factory- und Job-Login ist, die Rückfrage in einem neuen, unbearbeiteten GitHub-Kommentar mit `factory-stack-resume` auf einer eigenen Zeile bestätigen. GitHub liefert Autor und Bearbeitungsstatus; ein Kommentar unter dem gemeinsamen Login zählt auch bei abweichender Groß-/Kleinschreibung nicht. Ohne getrenntes berechtigtes Konto bleibt die Factory wartend: Thomas führt den Nachzug von Hand aus und bestätigt im Issue-Dialog; der gemeinsame Login entsperrt die Automatik auch dann nicht. Die Stapelbestätigung gilt für die beschriebene Lage und ersetzt weder `factory-resume` noch `factory-retry` oder die Antwort auf eine fachliche Rückfrage. Ist der Vorgänger ohne Merge geschlossen, warte auf einen nachweislich gemergten PR oder entferne die Abhängigkeit aus dem Kartentext und gegebenenfalls auch aus „blocked by“. Eine Bestätigung allein ändert nichts daran.

Wurde die Abhängigkeit geändert oder fehlt der PR, prüfe vor der Bestätigung den Zielstand und ggf. das PR-Ziel. Hat GitHub das Ziel nach „Delete branch“ bereits korrekt umgestellt, prüft die Factory nach Bestätigung noch die Zweighistorie und ändert das PR-Ziel nicht erneut. Ist der Push erfolgreich, aber der Zielwechsel scheitert, bleibt der Push stehen. Die Rückfrage nennt PR, bisheriges und geplantes Ziel und die beobachteten Zweigstände. Nach Bestätigung kann der Zielwechsel bei einem vorgerückten Standardzweig nach erneuter Konfliktprüfung nachgeholt werden, ohne erneut zu pushen. Nur wenn der ursprüngliche Folge-SHA noch auf dem Remote steht und der PR eindeutig derselbe ist, kann die Factory einen nicht angekommenen Push neu planen.

Rückt ein Zwischenziel nach einem erfolgreichen Push, aber vor Abschluss des Nachzugs vor, muss sein aktueller Commit im Folge-Zweig enthalten sein. Fehlt er, bleiben PR-Ziel und Folge-Zweig unverändert; der Nachzug bleibt offen und die Factory startet die Karte nicht. Integriere den genannten Zielstand von Hand in den Folge-Zweig, ohne den bereits angekommenen Commit zu ersetzen oder einen Force-Push zu verwenden. Bestätige danach die neue Rückfrage mit `factory-stack-resume`. Die Factory prüft beide Commit-Stände und den offenen Folge-PR, bevor sie das Ziel ggf. umstellt und den nächsten Lauf einplant. Sie pusht nicht erneut.

Wenn der Push nachweislich angekommen ist und GitHub für denselben offenen PR am unveränderten Ziel noch den alten Kopf meldet, wartet der Läufer ohne Rückfrage. Sobald der PR-Kopf im nächsten Poll mit dem geplanten Zweig-SHA übereinstimmt und die Historie den Zielstand belegt, holt der Läufer den Zielwechsel ohne zweiten Push nach. Hat sich der Plan geändert oder scheitert der Zielwechsel, bleibt die Bestätigung erforderlich.

Die Basiswahl und der Review-Abschluss für Stapelkarten prüfen den tatsächlichen Merge-Commit gegen die aktuelle Historie des Standardzweigs. Als Stapelkarte zählt eine Karte mit Stapeldatei, erkannten Abhängigkeiten oder einem PR-Ziel `factory/<nr>`. Andere Karten werden wie zuvor beim Merge ihres PRs abgeschlossen, auch bei einem Nicht-Standardziel. Wird B erst nach A ins alte Zwischenziel gemergt, genügt As früherer Merge nicht: Die Folgekarte braucht einen nachweislich passenden offenen Stapelzweig oder wartet. Wird B zuerst ins Zwischenziel gemergt und enthält `main` danach Bs Merge-Commit, kann die Folgekarte auf `main` bauen. Ein Squash-Merge des Vorgängers kann beim Nachzug einen Konflikt auslösen, wenn die Folgekarte dieselbe Stelle ändert: Der ursprüngliche Vorgänger-Commit fehlt dann in der Historie des Zielzweigs. Beim Merge-Commit bleibt der Vorgänger-Commit als gemeinsame Basis erhalten; der beschriebene Fall lässt sich dann in der Regel sauber nachziehen.

## Bekannte Grenzen

- Ein von Hand geschlossener nativer Vorgänger ohne gemergten PR blockiert die Folgekarte weiterhin. Eine Stapelbestätigung ersetzt den Merge oder das Entfernen der Abhängigkeit nicht.
- Beim Abruf geschlossener Review-Karten über `gh issue list` stehen nur die ersten 100 Kommentare zur Verfügung. Liegt eine Stapel-Rückfrage außerhalb dieser Liste, kann die Factory dieselbe Frage erneut stellen.

## Prüftore

Zusätzlich zum Standardzweig prüft die Factory bei Stapelläufen den Kopf des Basiszweigs. Ein gemeinsamer GitHub-Login und ein gemergter PR belegen nicht, dass der Merge von einem Menschen stammt. Ohne eindeutigen Nachweis lässt ein SHA-Wechsel am Standardzweig daher auch einen Stapellauf scheitern. Ein Merge in einen Zwischenzweig ändert den Standardzweig nicht.
