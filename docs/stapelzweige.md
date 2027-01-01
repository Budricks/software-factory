# Stapelzweige

Eine Folgekarte kann auf dem Kopf eines offenen Vorgänger-PRs bauen, wenn für den Vorgänger kein Job läuft. Die Factory protokolliert Basiszweig und Basis-SHA; der Folge-PR zielt auf den Vorgängerzweig und nennt die Vorgängerkarte. Mehrere offene Vorgänger müssen auf derselben Kette liegen. Zyklen lehnt die Factory immer ab. Wie hoch ein Stapel werden darf, hängt an der [Codex-Prüfstation](codex-pruefstation.md).

## Tiefe und PASS-Pflicht

Gezählt werden die offenen Karten der Kette einschließlich der neuen Folgekarte. In den Standardzweig gemergte Vorgänger zählen nicht mit und brauchen kein PASS.

| | Prüfstation aus | Prüfstation an |
|---|---|---|
| Höchstens | drei Karten | vier Karten |
| Codex-PASS | nicht nötig | für **jeden** offenen Vorgänger der Kette, je für seinen aktuellen Kopf |
| Karte darüber hinaus | wartet | wartet |

**Station an:**

- **Was als PASS zählt:** nur das Urteil im Zustand des Runners für genau diesen PR und Kopf. Ein Kommentar mit PASS-Text zählt nicht. Kein PASS sind: noch nie geprüft, neuer Kopf nach dem PASS, wartende oder laufende Prüfung, FAIL, „unklar“, „nicht ausgeführt“, `factory-codex-accept` und ein nicht lesbarer Zustand.
- **Wann es geprüft wird:** bei der Planung und unmittelbar vor dem Start erneut, für den Kopf, auf dem wirklich gebaut wird.
- **Für welche Läufe:** für jeden Lauf der Folgekarte, auch Abnahme, Rückgabe, `factory-change` und Nachtrag einer schon begonnenen Karte. Ihre eigene Codex-Prüfung und der Nachzug warten nicht darauf.
- **Ohne PASS wartet die Karte** ohne Rückfrage und ohne Kommentar. Auf dem Board steht „Wartet: Abhängigkeit/Antwort“, im Log nennt `plan:result` die betroffenen Vorgänger. Geht das PASS erst zwischen Planung und Start verloren, steht dort `stack:start-wait`.
- **Vorgänger, die beim Einschalten schon im Review liegen**, haben kein PASS. Ein Kommentar mit der eigenen Zeile `factory-codex-retry` auf der Vorgängerkarte startet die Prüfung.
- **Vorgänger mit abweichendem PR-Kopf** (nicht `factory/<nr>`) prüft die Station nicht. Die Folgekarte wartet dann bis zu deren Merge.

**Station aus, obwohl schon eine vierte Karte existiert:** Zweig, PR und Status bleiben unverändert, und die Karte bekommt keinen neuen Lauf, auch nicht über `factory-change` oder eine Rückgabe. Ein vorgemerkter Nachtrag entfällt ([Abschalten](codex-pruefstation.md#abschalten)). Ein bereits laufender Job endet noch regulär. Sie läuft weiter, sobald die Station wieder an ist oder ein Vorgänger gemergt wurde und die Kette damit wieder aus höchstens drei Karten besteht.

**Gewöhnliche Karten** ohne Stapel brauchen kein PASS ihrer nativen Abhängigkeiten.

### Merge-Reihenfolge

Thomas mergt von Hand, von unten nach oben:

1. Den untersten PR der Kette (Ziel: Standardzweig) mergen.
2. Warten, bis die direkte Folgekarte nachgezogen ist. Ihr PR zielt dann auf den Standardzweig.
3. Der Nachzug gibt ihr einen neuen Kopf. Es folgen Bau, Abnahme und bei eingeschalteter Station eine neue Prüfung. Erst mit dem neuen PASS laufen die Karten darüber weiter.
4. Dann diesen PR mergen, und so weiter.

Das PASS ist Bedingung für Läufe der Factory, keine Merge-Sperre auf GitHub. Eine andere Reihenfolge führt zu Zwischenmerges, siehe unten.

## Eine Karte auf einen Vorgänger setzen

Verwende im Kartentext eine Markdown-Überschrift und darunter GitHub-Issue-Nummern **aus demselben Repo**:

```markdown
## Vorgänger
- #42
```

**Zurückgebaut (#166):** Native GitHub-Abhängigkeiten („blocked by“) und `## Abhängigkeit` bzw. `## Abhängigkeiten` aktivieren für sich genommen keinen Stapel mehr. Ohne Stapeldatei, `## Vorgänger` oder bekanntes PR-Ziel `factory/<nr>` gilt wie vor #165: Offene oder unvollständig gelesene native Abhängigkeiten lassen die Karte warten, geschlossene geben den Start frei (auch von Hand und ohne PR). Der Grund: Für gewöhnliche Karten soll der Issue-Zustand maßgeblich bleiben, nicht die PR-Historie. Der alte Abschnittsname bleibt nur in einem bereits erkannten Stapel lesbar; für neue Stapel `## Vorgänger` verwenden.

Auch ein leerer `## Vorgänger`-Abschnitt schaltet die Stapellogik ein. Nur mindestens eine darin genannte lokale Kartennummer ersetzt die nativen Abhängigkeiten desselben Repos. Kurzkennungen wie `E02, C02` oder ausschließlich fremde Referenzen schalten sie nicht ab. Jede erkannte lokale Nummer im Abschnitt zählt, auch `#42` in „Nicht von #42 abhängig“; schreibe dort daher nur tatsächliche Vorgänger. Offene native Abhängigkeiten aus anderen Repos blockieren weiterhin den Start. Freitext wie `Vorgänger: E02, C02` wird nicht ausgewertet.

Für einen abweichenden PR-Kopf im selben Repo muss der PR eindeutig zugeordnet sein. Verwende z. B. eine eigene Zeile `Closes #42` im PR-Text, sodass der PR auch in der Timeline auffindbar ist. Bei geschlossenen Karten berücksichtigt die Factory auch GitHubs Zuordnung zum schließenden PR.

## Nach dem Merge

Die Factory prüft für die direkte Folgekarte die Historie und zieht sie höchstens eine Ebene nach. Bei einem Zwischenmerge muss das tatsächliche Ziel eindeutig aus den Abhängigkeiten des Vorgängers hervorgehen. Die Factory startet den Nachzug nur für einen registrierten Folge-Zweig ohne laufenden Job. Git ≥ 2.38 ist auf dem Läufer nötig (`git --version`, für `git merge-tree --write-tree`). Der Fetch holt die vollständige Historie der zwei benötigten Zweige und hat fünf Minuten Zeit. Der Push erfolgt nur als Fast-Forward; die Factory löscht keine Zweige und mergt keinen PR.

Im normalen Ablauf starten nach dem Nachzug Bau und Abnahme der Folgekarte erneut, auch aus `review`. Pausen, Rückfragen, Fehlschläge und Ablehnungen bleiben stehen. Bei der Planung werden gemeinsame Vorgänger pro Repo und Poll nur einmal gelesen; unmittelbar vor einem Stapelstart prüft die Factory die Vorgänger erneut. Ruhende Reviews werden nur bei registrierten Stapeln oder Karten mit `## Vorgänger` bis zu fünf Minuten nicht erneut gelesen. Eine sichtbar geänderte Karte wird im nächsten Poll verarbeitet. Bei einem Stapel kann ein Merge oder Push ohne Änderung am Issue daher bis zum nächsten regulären Neuabruf unentdeckt bleiben. Reviews ohne Stapeldatei und ohne `## Vorgänger` werden wie zuvor bei jedem Poll auf einen Merge geprüft.

Im lokalen Runner-Nachbau mit 0/1/10 ruhenden Review-Karten mit je eigenem Vorgänger fielen beim Neuabruf 2/7/43 GitHub-CLI-Datenabrufe an, in den Ruhe-Polls danach jeweils 2. Das entspricht bei Minuten-Polls und zehn unveränderten Karten grob 612 CLI-Aufrufen pro Stunde für dieses Repo (vorher 2.580 im selben Nachbau). Das ist keine Messung des GitHub-Kontingents: Einige CLI-Aufrufe nutzen GraphQL; Limits hängen von Zugang und API ab (typisch 5.000 REST-Anfragen pro Stunde für einen authentifizierten Nutzer). Lange Timelines, weitere Repos, aktive Karten und Nachzüge können deutlich mehr Abrufe verursachen.

Bei einem Konflikt oder geänderten Ständen nennt die Factory in einer Stapel-Rückfrage den Grund. Für die automatische Fortsetzung muss ein bereits unter `allowedUsers` berechtigtes Konto, das nicht der Factory- und Job-Login ist, die Rückfrage in einem neuen, unbearbeiteten GitHub-Kommentar mit `factory-stack-resume` auf einer eigenen Zeile bestätigen. GitHub liefert Autor und Bearbeitungsstatus; ein Kommentar unter dem gemeinsamen Login zählt auch bei abweichender Groß-/Kleinschreibung nicht. Ohne getrenntes berechtigtes Konto bleibt die Factory wartend: Thomas führt den Nachzug von Hand aus und bestätigt im Issue-Dialog; der gemeinsame Login entsperrt die Automatik auch dann nicht. Die Stapelbestätigung gilt für die beschriebene Lage und ersetzt weder `factory-resume` noch `factory-retry` oder die Antwort auf eine fachliche Rückfrage. Ist der Vorgänger ohne Merge geschlossen, warte auf einen nachweislich gemergten PR oder entferne die Abhängigkeit aus dem Kartentext und gegebenenfalls auch aus „blocked by“. Eine Bestätigung allein ändert nichts daran.

Wurde die Abhängigkeit geändert oder fehlt der PR, prüfe vor der Bestätigung den Zielstand und ggf. das PR-Ziel. Hat GitHub das Ziel nach „Delete branch“ bereits korrekt umgestellt, prüft die Factory nach Bestätigung noch die Zweighistorie und ändert das PR-Ziel nicht erneut. Ist der Push erfolgreich, aber der Zielwechsel scheitert, bleibt der Push stehen. Die Rückfrage nennt PR, bisheriges und geplantes Ziel und die beobachteten Zweigstände. Nach Bestätigung kann der Zielwechsel bei einem vorgerückten Standardzweig nach erneuter Konfliktprüfung nachgeholt werden, ohne erneut zu pushen. Nur wenn der ursprüngliche Folge-SHA noch auf dem Remote steht und der PR eindeutig derselbe ist, kann die Factory einen nicht angekommenen Push neu planen.

Rückt ein Zwischenziel nach einem erfolgreichen Push, aber vor Abschluss des Nachzugs vor, muss sein aktueller Commit im Folge-Zweig enthalten sein. Fehlt er, bleiben PR-Ziel und Folge-Zweig unverändert; der Nachzug bleibt offen und die Factory startet die Karte nicht. Integriere den genannten Zielstand von Hand in den Folge-Zweig, ohne den bereits angekommenen Commit zu ersetzen oder einen Force-Push zu verwenden. Bestätige danach die neue Rückfrage mit `factory-stack-resume`. Die Factory prüft beide Commit-Stände und den offenen Folge-PR, bevor sie das Ziel ggf. umstellt und den nächsten Lauf einplant. Sie pusht nicht erneut.

Wenn der Push nachweislich angekommen ist und GitHub für denselben offenen PR am unveränderten Ziel noch den alten Kopf meldet, wartet der Läufer ohne Rückfrage. Sobald der PR-Kopf im nächsten Poll mit dem geplanten Zweig-SHA übereinstimmt und die Historie den Zielstand belegt, holt der Läufer den Zielwechsel ohne zweiten Push nach. Hat sich der Plan geändert oder scheitert der Zielwechsel, bleibt die Bestätigung erforderlich.

**Gewollt und dokumentiert (#166):** Bei Stapelkarten prüfen Basiswahl und Review-Abschluss, ob der tatsächliche Merge-Commit in der aktuellen Historie des Standardzweigs enthalten ist. Beim Review zählt auch ein PR-Ziel `factory/<nr>` ohne Stapeldatei oder `## Vorgänger` als Stapel: Ein Merge ins Zwischenziel allein darf die Karte nicht als fertig markieren. Die Rückfrage nennt, soweit verfügbar, den Commit und den Standardzweig. Thomas integriert den Commit von Hand, ohne Force-Push und so, dass er in der Historie enthalten ist, und bestätigt danach im Issue. Die Factory prüft die Historie bei jedem betroffenen Poll erneut; ein Kommentar allein genügt nicht und ist für den Historiennachweis nicht erforderlich. Andere Karten werden wie zuvor beim Merge ihres PRs abgeschlossen, auch bei einem Nicht-Standardziel.

Wird B erst nach A ins alte Zwischenziel gemergt, genügt As früherer Merge nicht: Die Folgekarte braucht einen nachweislich passenden offenen Stapelzweig oder wartet. Wird B zuerst ins Zwischenziel gemergt und enthält `main` danach Bs Merge-Commit, kann die Folgekarte auf `main` bauen. Ein Squash-Merge des Vorgängers kann beim Nachzug einen Konflikt auslösen, wenn die Folgekarte dieselbe Stelle ändert: Der ursprüngliche Vorgänger-Commit fehlt dann in der Historie des Zielzweigs. Beim Merge-Commit bleibt der Vorgänger-Commit als gemeinsame Basis erhalten; der beschriebene Fall lässt sich dann in der Regel sauber nachziehen.

**Gewollt und dokumentiert (#166):** Ein Kommentar, der nur `factory-stack-resume` enthält, startet auch bei einer gewöhnlichen Karte keinen fachlichen Antwortlauf. Der Stapelbefehl ist keine Antwort auf die fachliche Rückfrage. Zusätzlicher Antworttext oder ein anderer gültiger Factory-Befehl im selben Kommentar bleibt wirksam.

## Bekannte Grenzen

- In einem ausdrücklich aktivierten oder bestehenden Stapel blockiert ein von Hand geschlossener nativer Vorgänger ohne gemergten PR weiterhin. Eine Stapelbestätigung ersetzt den Merge oder das Entfernen der Abhängigkeit nicht. Für gewöhnliche Karten gilt diese Grenze nicht.
- Für eine Rückfrage bei einem geschlossenen Review liest die Factory die Kommentarhistorie seitenweise, auch jenseits von Kommentar 100. Scheitert der Abruf, vertagt sie die Rückfrage für diese Karte, statt sie mit einer unvollständigen Historie erneut zu stellen.

## Prüftore

Zusätzlich zum Standardzweig prüft die Factory bei Stapelläufen den Kopf des Basiszweigs. Ein gemeinsamer GitHub-Login und ein gemergter PR belegen nicht, dass der Merge von einem Menschen stammt. Bei einem alleinigen SHA-Wechsel am Standardzweig zieht der Runner den Lauf nach und wiederholt alle Prüfungen wie unter [Anbieter und Prüftore](providers.md) beschrieben. Der Vorgängerzweig muss dabei seinen festgehaltenen Stand behalten. Ein Merge in einen Zwischenzweig ändert den Standardzweig nicht.
