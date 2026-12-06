# Factory-Bausteine aktualisieren

## Auftrag und Umfang

Thomas, 06.12.2026: „Dann setz den Updateplan bitte um. Erst die Pocock-Updates getrennt testen und unsere Anpassungen erhalten, danach den regelmäßigen Versionscheck einrichten. Produktiv erst nach meiner Freigabe.“

Arbeitszweig: `codex/factory-upstream-maintenance`, Ausgangspunkt `dd5a26b45b2d815b2cc56c04bee7e7414149b0d2`. Der laufende Runner und seine Konfiguration bleiben unverändert. Kein Merge, kein Produktiv-Rollout und kein automatisches Übernehmen fremder Commits sind Bestandteil dieser Freigabe.

| Paket | Status | Nächster Schritt |
|---|---|---|
| Pocock-Update und Erhalt der Factory-Anpassungen | Vorprüfung | Unabhängig gegengelesenen Zielstand im getrennten Image prüfen |
| Regelmäßiger Versionscheck | wartet auf Pocock-Test | Nur lesenden Vergleich bauen, testen und im aktuellen Chat terminieren |
| Produktive Übernahme | nicht freigegeben | Konkrete Fassung, Prüfbelege und Rückweg Thomas vorlegen |

## Vergleichsstände

- Factory-Original `AlexPEClub/software-factory`: `65d11b6ec0340c46f2ce0927f6cb6d004481676c`; unser Ausgangspunkt enthält alle Original-Commits (0 zurück, 33 voraus, inklusive Merge-Commits).
- Pocock bisher: `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`.
- Pocock-Testkandidat: `f72828b1963140a33111a18bb3c4c64ebac305bc` (28 zusätzliche Commits).
- Starter Kit: angepasster eingebetteter Bestand, ursprünglicher Import-Commit nicht belegt. Beobachtungsbasis `21a97bb597aab7f0376fe82eb7db9e7e17d455c3`, ausdrücklich kein Nachweis inhaltlicher Gleichheit.
- Factory Template: `e44c850e3130636d0d3574d1aa407a7d9a2c76ff`, nur Vorlage für neue Projekte.

## Abnahmekriterien

1. Fremde Skills bleiben unverändert am vollständigen Commit gepinnt. Keine Installation unter den persönlichen Skill-/Plugin-Orten der Macs.
2. Factory-Vorrang bleibt ausdrücklich: Spec unverändert, kein Merge/Push auf den Standardzweig, kein vorzeitiges Ready, keine Abnahme durch den Ersteller, Rückfragen über `factory-report`.
3. Der neue Code-Review erhält einen festen Vergleichspunkt; bestehende ADRs werden bei Ablösung verknüpft und als ersetzt gekennzeichnet statt aufgrund einer fremden Skill-Anweisung gelöscht.
4. Getrenntes Linux-Testimage mit vorhandener Laufzeit und neuen Skill-Dateien: Prüfung, neuer Bau, Wiederaufnahme, Rückfrage/Fehler und Abnahme über den echten Entrypoint im Nachbau. Fake GitHub und Fake Claude; Netz, echte Zugänge und Produktionsdaten fehlen.
5. Alle bestehenden Pflichtprüfungen einschließlich der OpenAI-Regressionsprüfungen; unabhängige Gegenprüfung des finalen Diffs. Ein deterministischer Nachbau beweist die Integration, nicht die Qualität zukünftiger Modellentscheidungen.
6. Versionscheck fragt ausschließlich GitHub lesend ab. Fehler/fehlende Baseline/divergierte Historie werden nicht als aktuell ausgegeben. Eingebettete Referenzbestände und Kandidaten werden nie als installierte Version bezeichnet.
7. Geplanter Wochencheck und Rücklesen des Zeitplans; kein Installer, kein Pull/Merge, keine Job-Auslösung und keine automatische Freigabe.

## Prüfumgebung und Rückweg

MacBook: eigener Git-Worktree. Mac Studio: getrennte Testcontainer über den dokumentierten Colima-Kontext `colima-factory`. Vorhandenes Laufzeitimage `sha256:c71e486848094ae84a4c5584003d568bf3b757f757b4841e35bf9e2df6ae6052`; kein Neuinstallieren von Claude/uv/OS-Paketen im Update-Test. Testimage bekommt einen eigenen Namen, nicht `latest`. Testausführungen ohne Netz und ohne Host-Mounts/Zugänge, temporäre lokale Repos im Container. Keine Browserprüfung auf dem Studio.

Vor einem späteren Rollout: freigegebene Git-SHA und Image-ID festhalten, tatsächlich laufende Konfiguration erneut messen, aktive Jobs auslaufen lassen, bisherigen Runner-Commit und bisherigen Image-Digest sichern. Bei Problemen ausschließlich auf diese zusammengehörige vorige Fassung zurückstellen. Produktionsbefehle werden erst für die konkrete Freigabe vorbereitet; kein ungebundenes `factory-rollout`.

## Erkenntnisse und Fehlversuche

- ✅ GitHub-Vergleich und Studio-Dockerfile stimmen beim bisherigen Pocock-Pin überein. Studio-Konfiguration nutzt `pocock` und einen festen Image-Digest.
- ❌ Der erste Prüfsummenversuch im laufenden OpenAI-Container scheiterte an Dateirechten. Das ist kein Nachweis fehlender Skills; die neue Integrationsprüfung verwendet ein eigenes Testimage unter dem vorgesehenen Nutzer.
- ❌ Eine erste Darstellung bezeichnete das frühe PR-Ready als neuen Konflikt. Gegenlesen zeigt: Diese Anweisung bestand schon am alten Pin. Neu sind PR-Body-Neufassung und Review-Kommentare; der bestehende Factory-Vorrang wird ausdrücklich erhalten.
- ⚠️ Neu am Zielpin: ADR-Anweisung verlangt Löschen abgelöster Entscheidungen; Factory-Override erhält die Entscheidungsspur. `perfect-docs` liegt unter `in-progress` und wird durch die bestehenden Installationsgruppen nicht aufgenommen.

## Belege

Prüfergebnisse, konkrete Image-/Commit-IDs und Terminierungsquittung werden nach Durchführung hier ergänzt. Diese Datei ist bis dahin keine Betriebsfreigabe.
