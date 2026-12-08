# #30: alte Bauausgabe bei fehlgeschlagener #154-Abnahme

## Nachgewiesen und offen

- Der freigegebene Host-Auszug in #30 korreliert `accept/new` (Start 16:33:32.643 UTC) und `accept/retry` (16:47:04.970 UTC) am 06.12.2026: jeweils Exit 1, fehlender Report, 18 Turns sowie derselbe Ergebnishash wie beim vorangegangenen Bau. Das erhaltene `openai-result.json` stammt laut mtime vom Bauabschluss; das append-JSONL enthält für beide Abnahmen keinen Workerstart, Request oder Abschluss. Auch die Worker-Promptdateien wurden nicht erneuert.
- Die 106 Bytes der erhaltenen `openai.err` haben SHA-256 `38341b41d6fffb0f1b8c233fcf7e2a68e5517496e054c4bd2bf145ae134817a3`. Lokal aus dem Entrypoint-Quelltext erzeugte **zwei** Zeilen `Vorbereitung des Repos fehlgeschlagen (Exit-Code 1).` (jeweils mit LF) ergeben genau Größe und Hash. Zusammen mit den Laufmetadaten lokalisiert das den Abbruch auf den Aufruf der Repo-Vorbereitung, vor Promptzusammensetzung und OpenAI-Arbeiter. Es ist kein Hinweis auf eine wiederaufgenommene Modellsession oder auf eine falsche Anweisung im Abnahmeprompt.
- Der Rückgabecode identifiziert **nicht** den fehlgeschlagenen Befehl. Insbesondere ist der synthetisch injizierte `git fetch`-Fehler kein Nachweis für den Host. Es fehlt pro damaligem Container ein vor dessen Entfernung gesicherter Fehler aus der Repo-Vorbereitung: Zeitpunkt (UTC), Befehlsklasse (Rechteabgabe, `gh`-Auth/Repoabfrage, `git`-Konfiguration/Fetch/Checkout/Reset/Clean, Checkout-Verzeichnis oder Setup-Konfig/Dateischreibzugriff), Exitcode und konkrete Fehlerklasse (z. B. Rechte/Eigentümer, Auth, Netzwerk, Ref, Dateisystem). Historische Runner-/Image-Identität bleibt ebenfalls unbelegt. Falls es bereits eine Sicherung gibt, nur diese Felder lokal projizieren, keine Rohlogs oder Secrets; andernfalls Retentionslücke festhalten. Der aktuelle Hostzustand ersetzt diese Evidenz nicht.

## Korrektur und Nachbau

Der Runner entfernt bei jedem neuen OpenAI-Job vor Containerstart neben Status und Prüfdateien auch Ergebnis und Fehlerdatei des vorigen Laufs. Der Worker-Verlauf (`openai.jsonl`) bleibt erhalten, wird aber nicht als neue Sitzung oder neues Ergebnis übernommen. Ein fehlender Report bleibt fehlgeschlagen; der Kommentar nennt den Exitcode und, bei einem Abbruch in der Vorbereitung, die feste Stufenkennung ohne Rohbefehle oder Rohlogs. Prüftore und Reportvertrag bleiben bestehen.

`image/openai/nachbau-e2e.test.ts` nutzt echten Runner-Start und -Abschluss, den Entrypoint, die Report-/Verify-Befehle und eine lokale Responses-API. Der Negativnachweis vor dem Fix ergab bei Exit 1 und null API-Aufrufen `failed:accept` mit **4 Bau-Turns** statt `null`. Mit dem Fix gibt es keinen alten Text, keine alten Turns und keine alte Fehlerausgabe; der synthetische Fehler ist als `git-fetch` sichtbar. Die separate frische Abnahme erzeugt ihren eigenen `accept`-Report und grüne Checks am gepushten SHA. Ein nicht erfülltes Kriterium erzeugt `rework`, nicht `review`. Ein später gepushter Commit mit altem Bau-Check bleibt abgewiesen.

## Nachbesserung nach bestätigt fehlender historischer Sicherung

Bei einem neuen fatalen OpenAI-Vorbereitungsfehler sichert der Entrypoint festen Schrittnamen, UTC-Zeit, Exitcode und eine Fehlerklasse in `openai.err`. Für umhüllte Befehle entsteht die Klasse nur aus den ersten 8 KiB des **eigenen** stderr (z. B. `dns`, `auth`, `permissions`); unbekannte Meldungen werden `unclassified`, leere erfasste Ausgabe `no-stderr`. Die Zuordnung ist ein Hinweis, kein Beweis für eine tieferliegende Ursache. Roh-stderr wird nicht gespeichert oder ausgegeben. Nichtfatales `.install`-Setup und dessen separates `setup.log` bleiben unverändert. Wenn die Vorbereitung gar nicht gestartet werden oder nicht in `/work` schreiben kann, ist die Stufendiagnose nicht garantiert; der Entrypoint gibt dann weiterhin eine generische Meldung mit Exitcode aus.

Der Runner übernimmt die bereinigte Diagnose vor dem Container-Aufräumen in das bestehende `runs/*__<Repo>__<Issue>__<Phase>.json` (`errTail`, verknüpft über `runId`, `phase`, `mode` und `exitCode`). Diese Felder genügen für einen späteren begrenzten Export, ohne Rohlogs zu sichern oder auszugeben. Ein weiterer Start leert `openai.err`, nicht den Laufbeleg. Der Nachbau bestätigt dies für einen DNS-Fehler bei `git-fetch` und einen unbekannten Fehler bei `git-checkout` mit Exit 42. Beide erreichen den Worker nicht. Keiner dieser Fehler ist ein neuer Hostbefund zu #154.

## Befund aus der unabhängigen Abnahme von PR #31

`git ls-remote` mit Exit 128 wurde zuvor wie „Branch fehlt“ behandelt. Dadurch konnte die Abnahme den Standardbranch prüfen und ohne passenden Verify-SHA `review` melden. Das ist im Nachbau reproduziert, **nicht** als damaliger Auslöser von #154 belegt.

Der Runner ermittelt für `accept/new` und `accept/retry` den offenen PR des Arbeitsbranches im selben Repo und hält URL und Head-SHA in Container-Labels fest. Der Entrypoint vergleicht die exakte Remote-Ref, den lokal geholten Ref und den vorbereiteten Checkout mit diesem SHA. Bei fehlender Ref (Exit 2) oder technischem Git-Fehler wird vor dem Arbeiter abgebrochen. Für OpenAI bleibt der Laufbeleg auf Stufe, UTC, Exitcode und Fehlerklasse begrenzt. Im Bau ist ein noch nicht existierender Arbeitsbranch zulässig, ein technischer Abfragefehler dagegen kein Grund für einen Basis-Fallback.

`factory-report accepted` reicht den Bericht ein, ohne Review-Label oder Erfolgskommentar zu veröffentlichen. Der Runner veröffentlicht erst nach sauberem Laufabschluss: Abnahmephase und frischer Bericht für die festgehaltene PR-URL, frische grüne Pflichtchecks auf genau dem Start-SHA und erneute Bestätigung des offenen PR-Heads auf GitHub. Die Meldung nennt den geprüften SHA explizit. `rework` und `unresolved` bleiben negative Ergebnisse und brauchen keine grünen Pflichtchecks.

## Freigabesperre und Rückweg (kein Rollout)

Diese Änderung korrigiert den falschen Laufbezug der Ausgabe und macht einen frühen Abbruch diagnostizierbar. Sie behebt **nicht nachweislich** den damaligen Auslöser. Kein Neustart von #154 zur Diagnose. Ein späteres Freigabepaket muss den unabhängig geprüften vollständigen Kandidaten-Commit (Runner) und den daraus gebauten und unabhängig geprüften Job-Image-Digest als Paar festhalten. Zusätzlich den unmittelbar vor Freigabe tatsächlich geladenen Runner-Stand und den effektiven Image-Digest als Rückweg sichern; `latest` und der im Export nur aktuell beobachtete Runner-Stand sind keine Rückrollreferenzen. Die Paketprüfung muss die offene Ursache und die Auswirkungen gemeinsam mit überlappenden PRs #24/#29 bewerten. Eine Diagnosekorrektur allein ist keine Freigabe für #154.

### Ausstehende Freigabeakte für Runner und Job-Image

| Eintrag | Nachweis vor Freigabe |
|---|---|
| Kandidat: Runner | Vollständiger Commit des unabhängig geprüften PR-Heads; keine Übernahme auf einen abweichenden Merge-Commit ohne erneute Prüfung. |
| Kandidat: Job-Image | Aus genau diesem Commit gebautes Image, unveränderliche Referenz `…@sha256:…`, Plattform und Nachweis der Paketprüfung (Startbindung, beide Branch-Fehler, gültige und negative Abnahme, falscher Verify-SHA). |
| Rückweg | Tatsächlich geladenen Runner-Commit und effektiven unveränderlichen Digest des gleichzeitigen Job-Images vor dem Wechsel durch den bereits berechtigten Betreiber bestätigen und verfügbar halten. |
| Entscheidung | Separate Betreiberfreigabe für das geprüfte Paar, dokumentierter Wechsel **beider** Komponenten und dokumentierter Rückweg. Kein Mischbetrieb: altes Job-Image veröffentlicht `accepted` sofort, neues Job-Image erwartet die Head-Übergabe des neuen Runners. |

Im Bau-Worker fehlen Docker/Image-Build und belastbare Hostdaten für das aktive Rückrollpaar. Die Quellchecks ersetzen daher weder den geprüften Kandidaten-Digest noch das Rückrollpaar. Keine Ersatzwerte aus Tags, simulierten Digests oder dem historischen Auszug verwenden; Freigabe bleibt gesperrt.

Erst nach belegter Behebung, unabhängiger Factory-Prüfung und separater Betreiberfreigabe: den versionsgebundenen Wechsel nur ohne laufende betroffene Jobs planen (insbesondere #155 nicht unterbrechen); bei Rücknahme das zuvor dokumentierte Runner-/Image-Paar wiederherstellen, keine Job-/Prüfartefakte bearbeiten. Danach für #154 Draft-PR #157, `factory/154` und den erwarteten SHA `601645aa9e1f632af644327d59b30de568c204bf` lesend abgleichen. Nur bei Übereinstimmung Startlabel und berechtigten `failed:accept`-Fortsetzungshinweis **einmal** setzen. Die neue unabhängige Abnahme prüft Pflichtchecks und Akzeptanzkriterien am Draft-Head und meldet ein phasenbezogenes Ergebnis mit SHA, auch bei Nichtbestehen. Bei Blockade Evidenz sichern und melden, nicht wiederholen. Kein App-Neubau im Rahmen dieser Korrektur.
