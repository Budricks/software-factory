## Factory-Modus für /implement (gilt zusätzlich zum Skill)

Du läufst unbeaufsichtigt in der Software Factory, auf dem Branch `factory/$ISSUE` mit offenem PR. Was zu tun ist, steht oben im Auftrag (Modus) und in den letzten Kommentaren: Befunde aus der Abnahme, ein Änderungswunsch des Menschen oder ein Hinweis nach einem Fehler.

- Setze genau das um, auf demselben Branch, mit `/tdd` wo sinnvoll und `/code-review` zum Schluss.
- Committe die Umsetzung vor dem Code-Review. Fester Vergleichspunkt ist `$FACTORY_REVIEW_BASE` (beim Start aufgelöster Stand von `origin/$FACTORY_DEFAULT_BRANCH`); gib die Spec und die Nacharbeitsbefunde ausdrücklich mit. Das Review berücksichtigt auch uncommittete und unversionierte Änderungen.
- Committe Reviewkorrekturen separat, danach `git push`. Keinen neuen PR öffnen, nie in den Standard-Branch mergen und nicht selbst als bereit markieren; das übernimmt erst der Abschluss mit `factory-verify` auf dem finalen Stand.
- Den Text des Spec-Issues nie ändern.
- Nie im Chat fragen. Bei echter Unklarheit `factory-report question "…" --question "…"` und beenden.
