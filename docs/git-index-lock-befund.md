# Befund: Git-Indexsperre nach der Abnahme (#156)

## Reihenfolge beim OpenAI-Abnahmestart

1. Der Läufer `runner/main.ts` (`launch`, `dockerRunArgs`) bereitet Job-Dateien vor und bindet den bestehenden Job-Ordner als `/work` in den Container ein. `job:started` kommt nach `docker run -d`; es markiert keinen bestimmten Schritt im Entrypoint. Läuferseitige GitHub-Abfragen zur Startprüfung greifen nicht auf den Git-Index im Job-Repo zu.
2. `image/entrypoint.sh` ruft die Vorbereitung als `pwuser` auf. Diese richtet die Git-Anmeldung ein, klont nur ohne `repo/.git`, holt `origin` und macht einen Checkout. Existiert der gewünschte Remote-Branch, folgen in der Abnahme `git reset --quiet --hard "origin/$BRANCH"` und `git clean -ffdxq`. Checkout und Reset können bei der Aktualisierung des Arbeitsbaums Smudge-Filter ausführen und den Index sperren. Diese Git-Schritte laufen **vor** dem Setup. Schlägt einer fehl, startet der OpenAI-Arbeiter nicht.
3. Danach führt der Entrypoint den projektspezifischen `.install`-Befehl aus `.factory/setup.json` aus (`bash -lc`); dessen Ausgabe geht nach `/work/setup.log`. Die letzte Änderung der Datei datiert die letzte Ausgabe, nicht zwingend das Ende des Befehls oder aller von ihm gestarteten Prozesse.
4. Nach Rückkehr aus dem Setup schreibt die OpenAI-Vorbereitung nur noch `/work/default-branch`. Der äußere Entrypoint schreibt die Auftrags- und Anweisungsdateien und startet den Arbeiter. In diesem Übergang steht kein weiterer Git-Aufruf im Entrypoint. Die Abnahmeanweisung (`image/openai/accept.md`) fordert später Git-Aufrufe per Werkzeug an, unter anderem `git rev-parse HEAD` und `factory-verify` (beginnt mit `git status --porcelain`). Auch scheinbar lesende Befehle wie `git status` können beim Auffrischen des Index eine optionale Indexsperre nehmen. Das macht einen solchen Aufruf zu einem Prüfpunkt, nicht zu einem nachgewiesenen Verursacher.

## Was die Betriebsbelege eingrenzen

Laut Leitstand entstand die leere Sperrdatei bei ee#380, ee#382 und ee#381 41, 43 bzw. 33 Sekunden nach `job:started`, jeweils fünf Sekunden nach der letzten Ausgabe in `setup.log`. Wenn das Log aus dem jeweiligen Abnahmelauf stammt, waren Checkout und Reset dieses Entrypoints zu diesem Zeitpunkt bereits zurückgekehrt. Der Zeitabstand belegt weder den ersten Schritt nach dem Setup noch den schreibenden Prozess. Bei ee#382 erreichte die Abnahme den Agenten und bestand. Ein durch SIGKILL beendeter synchroner Entrypoint-Reset hätte das verhindert. Die Nachstellung unten erklärt daher einen möglichen Abbruchmechanismus, aber nicht die beobachtete Serie.

## Isolierte Nachstellung

```bash
node --experimental-strip-types --test scripts/git-index-lock.test.ts
```

Der Test verwendet echtes Git und ein temporäres Repo mit lokal angelegter Remote-Tracking-Ref, ohne Docker, Netz oder Zugriff auf Betriebsdaten. Ein ununterbrochener Reset lässt keine Sperre zurück und der Checkout gelingt. Danach hält der Test den Reset im Smudge-Filter an, prüft die leere `.git/index.lock` und den blockierten Checkout (Exit 128), ohne die aktive Sperre zu verändern. SIGKILL beendet die eigene Reset-Prozessgruppe; dieselbe leere Datei bleibt zurück, und derselbe Checkout scheitert erneut mit Exit 128. Das ist ein Test des Fehlermechanismus, kein Rot/Grün-Beleg für eine Reparatur.

## Offen

Die historischen Container- und Prozessbelege fehlen. Für eine Zuordnung fehlen insbesondere PID und Befehl bei der ersten Anlage sowie der weitere Verlauf der Sperrdatei. Erst nach Thomas' Freigabe kann der Leitstand bei einem Testauftrag auf dem Studio Git-Trace2 mit einer Host-/VM-seitigen Beobachtung von Anlage, Rename bzw. Unlink und Prozessende zeitlich abgleichen. Sinnvolle Zeitmarken sind das tatsächliche Setup-Ende und der erste Werkzeugaufruf des Arbeiters. Es wurde kein Produktionslauf gestartet und keine automatische Löschung oder Änderung am Laufverhalten eingebaut.
