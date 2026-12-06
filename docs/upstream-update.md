# Factory-Bausteine aktualisieren

## Auftrag und Umfang

Thomas, 06.12.2026: „Dann setz den Updateplan bitte um. Erst die Pocock-Updates getrennt testen und unsere Anpassungen erhalten, danach den regelmäßigen Versionscheck einrichten. Produktiv erst nach meiner Freigabe.“

Arbeitszweig: `codex/factory-upstream-maintenance`, Ausgangspunkt `dd5a26b45b2d815b2cc56c04bee7e7414149b0d2`. Der laufende Runner und seine Konfiguration bleiben unverändert. Kein Merge, kein Produktiv-Rollout und kein automatisches Übernehmen fremder Commits sind Bestandteil dieser Freigabe.

| Paket | Status | Nächster Schritt |
|---|---|---|
| Pocock-Update und Erhalt der Factory-Anpassungen | im getrennten Image geprüft, unabhängig gegengelesen | Konkreten Kandidaten Thomas zur Produktiventscheidung vorlegen |
| Regelmäßiger Versionscheck | geprüft, terminiert und zurückgelesen | Erster regulärer Wochenlauf am 07.12.2026 um 09:30 Europe/Madrid |
| Produktive Übernahme | nicht freigegeben | Konkrete Fassung, Prüfbelege und Rückweg Thomas vorlegen |

## Vergleichsstände

- Factory-Original `AlexPEClub/software-factory`: `65d11b6ec0340c46f2ce0927f6cb6d004481676c`; unser Ausgangspunkt enthält alle Original-Commits (0 zurück, 33 voraus, inklusive Merge-Commits).
- Pocock bisher: `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`.
- Pocock-Testkandidat: `f72828b1963140a33111a18bb3c4c64ebac305bc` (28 zusätzliche Commits).
- Starter Kit: angepasster eingebetteter Bestand, ursprünglicher Import-Commit nicht belegt. Beobachtungsbasis `21a97bb597aab7f0376fe82eb7db9e7e17d455c3`, ausdrücklich kein Nachweis inhaltlicher Gleichheit.
- Factory Template: `e44c850e3130636d0d3574d1aa407a7d9a2c76ff`, nur Vorlage für neue Projekte.

## Praktischer Nutzen des Pocock-Updates

Der Vergleich `d653911…` → `f72828b…` enthält 28 Commits einschließlich Zusammenführungen und Dokumentationskorrekturen, nicht 28 neue Funktionen. Für die Factory relevant:

- `code-review` prüft zusätzlich staged/unstaged Änderungen und neue, nicht ignorierte Dateien. Unfertig eingecheckte Arbeit fällt dadurch nicht aus dem Vergleich.
- `implement` lädt zum Ticket dessen Spezifikation und hält die Umsetzung vor dem Review als Commit fest.
- `implement-spec` aktualisiert die PR-Beschreibung und veröffentlicht Reviewberichte; die Factory erhält dabei ihre eigenen Freigabetore.
- `implement-spec` delegiert auch Fehlersuche. Das soll den Kontext des Koordinators erhalten; die Wirkung ist nicht durch deterministische Tests belegt. Unsere Vorgabe beschränkt diese Delegation auf den Claude-Weg.
- Klarere Ticket-Elternverweise, Beziehungen im Fachglossar und datierte Übergaben verbessern die Nachvollziehbarkeit.

Der lesende Wochencheck und der feste Review-Vergleichspunkt sind unsere Ergänzungen. Das upstream vorgesehene Löschen abgelöster Architekturentscheidungen übernehmen wir nicht; die Historie bleibt erhalten. Der neue Entwurf `perfect-docs` liegt außerhalb der installierten Skill-Gruppen.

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
- ❌ Der erste Testkontext wurde als unkomprimiertes PAX-Tar vom Docker-Eingang als Dockerfile gelesen. Kein Container entstand. Lösung: gzip-komprimiertes Kontextarchiv; derselbe Inhalt wurde anschließend korrekt gebaut.
- ❌ Die erste neue Delegationsregel war im gemeinsamen Playbook auch auf OpenAI lesbar und hätte dessen Ablauf widersprochen. Unabhängiger Prüfer fand den Konflikt. Lösung: ausschließlich Claude-Bau mit `/implement-spec`; OpenAI folgt ausdrücklich seiner eigenen Phasenanweisung ohne Unteragenten. Korrektur `1f31fc1dc162b95f6f825b47ee30090d1b65c0d0` unabhängig gegengelesen.
- ❌ Der erste Checker-Test fand eine falsche Erkennung des CLI-Einstiegs hinter dem macOS-`/tmp`-Symlink und eine zu weite Validierung führender Bindestriche in Quellen-IDs. Beides korrigiert und mit Gegenbeispielen abgesichert.

## Belege

### Erste Integrationsprüfung (06.12.2026)

- Code `bae55cbef288cd8f849bbae69578558d5bdd3896`, Testimage `sha256:52882bce9250cb52dc4044296497883627b6e65b7c0dea7ca3233791281f1131`, Basisimage `c71e4868…` wie oben.
- Pocock: 12/12 bestanden. Originaldateien (89 einschließlich Lizenz), Review-Diff mit uncommitteten/unversionierten Dateien, neuer Bau, vorhandene Tickets, Wiederholung, Nacharbeit, Änderungswunsch, Rückfrage, Fehlerabbruch, rote Pflichtprüfung und getrennte Prüf-/Abnahmephase.
- Vollregression: 218 Tests, 217 bestanden, 1 Root-Test planmäßig übersprungen; anschließend gesonderte echte UID-/Zugangstrennung: 7/7 bestanden, 0 übersprungen. Nur synthetische Testzugänge, keine echten Werte.
- Log SHA-256 Vollregression `1d75a907affecda967f13475988588d7495b63e68daa4255345d77e3234a9dd3`; Zugangstrennung `d94c9d9cb51dcd8d6ead45d56a32ca0f351d36e94e4f89cb624295eef32c0751`.
- Unabhängige Quellprüfung auf `1f31fc1…`: bestanden, einschließlich eigener GitHub-Tree-/Blob-Prüfung aller 89 Dateien (keine Differenz zum SHA-256-Manifest). Die korrigierte Playbook-Zeile braucht noch den abschließenden Image-/Phasennachweis.

Diese Prüfung verwendet den echten Entrypoint, `factory-verify` und `factory-report` gegen lokale Nachbauten. Sie ist **kein echter Claude-Modellpilot**. Insbesondere das Verbot vorzeitiger PR-Freigabe bleibt eine Anweisung an das Modell; der Runner verhindert ein erfolgreiches Bau-Ergebnis ohne passende Prüfung, nicht jeden verfrühten GitHub-Klick. Ein späterer begrenzter Modellpilot ist vor breiter Nutzung empfehlenswert und muss separat als solcher belegt werden.

### Finaler Integrationsnachweis

- Getesteter Quellstand `e9dd5d1e6115bccb078336105a54b80a97957e30`, einschließlich der korrigierten Claude-/OpenAI-Abgrenzung und Versionschecker.
- Getrenntes Testimage `factory-upstream-test:e9dd5d1`, ID `sha256:7c4e0ddd43a2c1ff7c9656d150cd0d213885f6aa29edf9e1de8d156fa6eeba71`. Vom festen vorhandenen Laufzeitimage abgeleitet, nur Original-Skills und Factory-Dateien ausgetauscht; keine unbemerkten Updates von Claude/uv/OS-Paketen. Der normale Dockerfile-Neubau könnte weitere ungepinnte Werkzeuge aktualisieren und ist deshalb **nicht** durch diese Image-Prüfung abgenommen.
- Finale Vollregression: **232 Tests, 231 bestanden, 0 fehlgeschlagen, 1 Root-Test planmäßig übersprungen**. Der gesonderte 7/7-Root-/Zugangsnachweis bleibt für den unveränderten Zugangs-Code gültig. Endgültiges Image enthält nachweislich alle 89 unveränderten Pocock-Dateien und die korrigierten Factory-Overlays.
- Belege: [Build](evidence/2026-12-06-upstream/build-final.txt), [finale Regression](evidence/2026-12-06-upstream/regression-final.txt), [Zugangstrennung](evidence/2026-12-06-upstream/access-tests.txt), [echter Herstellervergleich des Kandidaten](evidence/2026-12-06-upstream/version-check-candidate.json), [Vergleich des bisherigen Studio-Quellpins](evidence/2026-12-06-upstream/version-check-operating-source.json).
- Unabhängige Prüfung: Pocock-Quellen auf `1f31fc1…` und Checker auf `5523f87…` bestanden. Spätere Änderungen bis `e9dd5d1…` betreffen Nachweise/Anleitung, nicht die geprüfte Implementierung.
- Produktionskontrolle: Studio-Quellstand weiterhin `4c3765b0ccf15bd5cba7bba4639b8ddf93852920`, bisheriger Pocock-Pin `d653911…`; beobachteter laufender Auftrag weiterhin auf Image `c71e4868…`. Keine Produktionskonfiguration geändert und kein Dienst neu gestartet.

Diese Datei ist keine Betriebsfreigabe.

### Echter Codex-Pilot auf ausdrücklichen Wunsch

Thomas, 06.12.2026: „Ja mach einen Lauf, allerdings mit Codex und nicht mit Claude.“

Durchgeführt als echte Codex-Agentenarbeit dieser Desktop-Sitzung, mit den unveränderten Pocock-Dateien `implement`, `tdd` und `code-review` am Zielpin. Kein simuliertes Modell und kein Claude-Aufruf. Die Skill-Dateien wurden vollständig gelesen; ein nicht vorhandenes Skill-Werkzeug wurde nicht simuliert. Der Factory-OpenAI-Worker verwendet eigene Phasen ohne Pocock-Skills und wäre daher kein Nachweis dieser Skill-Änderungen gewesen.

- Lokales synthetisches Repo ohne Remote: `/tmp/factory-codex-pilot-20261206/repo`; Baseline `a3e68c01edd947d780bb2b8d02d0c1af7877b9a1`, Umsetzung `e189dc1e5755b25c8578e0524b79e6ea2244f902`. Kleine reine Funktion für Versionsmeldungen; Spezifikation und Standardzweig unverändert.
- Ersteller las Ticket und vollständige Spezifikation, meldete sieben beobachtete Rot→Grün-Zyklen und hielt die Umsetzung vor dem Review als Commit fest. Abschließend **9/9 Tests bestanden**, von unabhängiger Spec-Prüfung erneut bestätigt.
- Original-Reviewverfahren mit zwei frischen parallelen Codex-Prüfern: **Standards 0 Befunde, Spec 0 Befunde**. Der Ersteller nahm seine Arbeit nicht selbst ab.
- Getrennte Blindprobe unter `/tmp/factory-codex-pilot-20261206/probe`: absichtlich eine tracked/uncommitted Änderung und eine untracked Zusatzdatei eingeführt. Zwei neue Prüfer erhielten keine Soll-Fundliste. Die Spec-Achse fand den falschen `current`-Status bei `reachable:false, behind:0` sowie den zusätzlichen nicht beauftragten Export. Die Standards-Achse fand im neuen Dateicode Mutation, Typumwandlung und fehlende Typfehler; zwei weitere Hinweise wurden ausdrücklich als Heuristik bezeichnet. **8/9 Tests** in der absichtlich fehlerhaften Kopie; die neue Datei wurde inhaltlich geprüft, obwohl sie nicht von den vorhandenen Funktionstests importiert wird.
- Die fehlerhafte Probe bleibt getrennt; keine Reparatur und keine Übernahme dieser Defekte in den sauberen Stand. Kein Produktionszugriff, kein Push aus dem Pilotrepo, keine Installation.

Belege: [Quellstände und Prüfsummen](evidence/2026-12-06-upstream/codex-pilot/manifest.json), [Auftrag](evidence/2026-12-06-upstream/codex-pilot/SPEC.md), [Umsetzung](evidence/2026-12-06-upstream/codex-pilot/version.mjs), [Tests](evidence/2026-12-06-upstream/codex-pilot/clean-tests.txt), [absichtliche Arbeitsbaumänderung](evidence/2026-12-06-upstream/codex-pilot/probe-tracked.diff), [absichtliche neue Datei](evidence/2026-12-06-upstream/codex-pilot/probe-untracked.mjs).

**Urteil und Grenzen:** Der begrenzte echte Codex-Skillpilot ist bestanden. Er belegt an dieser Aufgabe Umsetzung, unabhängige Prüfung und die inhaltliche Erfassung uncommitteter/neuer Dateien. Er ist kein vollständiger Factory-Lauf, kein Codex-CLI-Lauf, kein Claude-Nachweis und kein Test echter GitHub-PR-Übergänge oder der `implement-spec`-Delegation. Die Codex-Sitzung hatte keine technisch vollständige Gesamtsandbox; Trennung erfolgte über das lokale Testrepo ohne Remote, synthetische Daten und begrenzte Agentenaufträge. Keine allgemeine Zuverlässigkeits- oder Produktivfreigabe ableiten.

## Bedienung des Versionschecks

Auf dem **MacBook**, im geprüften Factory-Checkout:

```bash
node scripts/check-upstreams.ts
node scripts/check-upstreams.ts --json
```

Der Pocock-Vergleich nutzt standardmäßig den Dockerfile-Pin dieses Checkouts. Vor dem Rollout ist das ein **Testkandidat**, kein Betriebsstand. Für den getrennt und lesend ermittelten Quellstand des Mac Studio kann der Aufrufer `--pocock-ref <vollständige SHA>` übergeben. Die Ausgabe kennzeichnet diese Herkunft ausdrücklich und beweist auch dann keine Image-Installation. Misslingt die Studio-Abfrage, ist der Betriebsbezug **unbekannt**; der lokale Kandidatencheck darf das nicht verdecken.

`upstream-sources.json` hält Herkunft und Art der vier Basen fest. Die Factory-Basis wird nach einem späteren geprüften Upstream-Merge auf die tatsächlich übernommene Hersteller-SHA nachgezogen. Beim Starter Kit ist der ursprüngliche Importstand weiterhin unbekannt; neue Herstelleränderungen verlangen inhaltlichen Vergleich mit unserer eingebetteten Fassung. Die Template-Basis dient nur zur Beobachtung neuer Projektvorlagen.

Der Checker löst die Herstellerreferenz zuerst auf eine vollständige SHA auf und vergleicht danach feste Stände. Fehler, ungültige Antworten und fehlende Basen werden **unknown**, abweichende Historie **history-changed** (Exit 1). Neue Commits ergeben **updates-available**, technisch erfolgreicher Check (Exit 0). Ein begrenzter GitHub-Dateiauszug wird gekennzeichnet. Keine Dateiänderung, kein Pull/Merge und kein Installer.

### Nachweis des Checkers

Implementierung `5523f87439c3200bca66a4146834501d3dc7c3e7`, unabhängig geprüft. 14/14 Tests, durch Prüfer selbst wiederholt. Getrennte reale GET-Proben bestätigen: Kandidat `f72828b…` aktuell, bisheriger Studio-Quellpin `d653911…` 28 Commits zurück; Factory-/Starter-Kit-/Template-Basen unverändert. Eine unveränderte Beobachtungsbasis bedeutet nicht, dass die eingebettete Software identisch oder aktuell installiert ist.

### Wochenplan

Eingerichtet: montags 09:30 **Europe/Madrid**, als nur lesende Codex-Routine im aktuellen Chat auf dem MacBook. ID `087635a6-eff3-4f10-a64e-4c9fd7a56e37`, Name „Factory-Bausteine wöchentlich prüfen“, Status **ACTIVE**. Anlage über `automation_update`, anschließend `view` und gespeichertes `automation.toml` zurückgelesen: Wochenregel Montag 09:30, richtige Chat-ID, richtiger Prompt und aktive Einstellung. Erster regulärer Lauf vorgesehen am 07.12.2026; eine tatsächliche automatische Auslösung ist vor diesem Termin noch nicht belegt.

Die Routine hat keinen Auftrag zur Übernahme oder zum Start von Factory-Jobs. Checker und Quellenverzeichnis sind im Auftrag per SHA-256 gebunden; veränderte/fehlende Dateien führen zu einer offenen Prüfung statt Ausführung. Der aktuelle Checkout unter `/Users/thomasswiderski/.codex/worktrees/factory-upstream-maintenance/software-factory` muss erhalten bleiben; bei späterem Umzug ist die Routine gezielt umzustellen. Laufendes MacBook und verfügbare lokale Codex-Ausführung sind Voraussetzungen; kein vom MacBook unabhängiger Serverdienst. Rückweg: diese Routine über „Geplant“ pausieren; das ändert die Factory nicht.

## Vorbereitete Produktivübernahme mit Rückweg

Auftrag vom 06.12.2026: konkreten Stand vorbereiten, Umstellung erst nach Thomas’ Freigabe. [Freigabepaket Factory-Pocock-20261206-R1](../deploy/pocock-20261206/README.md) bindet Zielcommit `321f8a0dbc89e4f7a73e6acf0069ad78d7d43e25`, beide Betriebsimages und Manifest `08dc5dcba82bba81f78f8cfc977cb31478bb0c8ce4698dfe9ba67612921fe1fd`. Getrennte Images und lokales Git-Bundle vorbereitet, Altimage archiviert; kein Produktionscheckout, keine Konfigurationsänderung, kein Dienstneustart. Die neue Basisbindung für projektspezifische Images wurde notwendig, damit auch die Hausverwaltung den freigegebenen Stand verwendet. Beide Linux-Regressionen: 237 bestanden, 1 planmäßiger Root-Skip; gesondert 7/7 Root-Prüfungen. Rückweghelfer: 12/12 Fixturetests. Unabhängige Prüfung bestätigte Quell-/Image-/Rezeptbindungen, Bundle und Helferprüfsummen und wiederholte die Helfertests. Der echte sudo-Betriebsweg bleibt bis zur freigegebenen Ausführung durch Thomas ungeprüft. Vollständiger Ablauf, Einschränkungen und Fehlversuche stehen im Freigabepaket.
