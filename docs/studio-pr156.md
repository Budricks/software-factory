# PR156: befristete Studio-Vorschau nach dem Merge

PR156 in `Budricks/entscheidungs-eingang` wurde mit Head `174f27ddf9eb3c27a714dac4a3f5b1e5e4197a19` gemergt. Der Factory-Runner verwaltet nur offene PRs; die alten Links `:4003` und `:4001` sind **keine** Adressen für diesen Stand. Die vor dem Merge belegte laufende App und `sf-caddy` werden nicht verwendet oder verändert. Die Ursache des historischen zweiten Exit 137 bleibt offen; sie ist kein Vorbehalt gegen diese getrennte Bereitstellung.

## 1. Vorbereiten (autorisiertes Studio, nicht im Worker)

Voraussetzungen: macOS mit bereits laufendem Profil `factory` und Kontext `colima-factory` (Docker Engine ≥ 28, BuildKit, lokales `software-factory-job:latest` aus dem bestehenden Factory-Betrieb), `jq`, `curl`, `htpasswd` mit bcrypt und eine auf diesem Mac verfügbare Tailscale-CLI mit Serve-Rechten. MagicDNS und HTTPS müssen bereits für das Tailnet eingerichtet sein; für die Demo keine ACL, kein Funnel, keine Host-Firewall und keine Colima-Konfiguration ändern. Einen autorisierten Test-Client mit Tailnet-Zugriff verwenden. Keine anderen Operatoren gleichzeitig denselben Port bzw. diese Vorschau verwalten. Vor dem Build auf Studio ausreichend VM-Ressourcen prüfen; bei Druck auf aktive Aufträge verschieben, nicht andere Container stoppen oder Limits erhöhen.

Im ausgecheckten, geprüften Stand von Factory-PR #33 auf Studio, mit einem vorhandenen autorisierten lokalen App-Klon (Pfad anpassen):

```bash
APP_REPO="$HOME/entscheidungs-eingang"
SHA=174f27ddf9eb3c27a714dac4a3f5b1e5e4197a19
gh pr view 156 -R Budricks/entscheidungs-eingang --json headRefOid,state
git -C "$APP_REPO" fetch origin "$SHA"
docker --context colima-factory image inspect software-factory-job:latest --format '{{.Id}}'
bash scripts/studio-pr156.sh build "$APP_REPO"
```

Nur der Sollcommit wird per `git archive` in den Build gegeben (kein Worktree, `.git`, lokale `.env`, Host-Zugang oder Socket). `npm ci` benötigt Paket-/Engine-Downloads, der Build selbst läuft ohne Netzwerk. Laufzeit: frische SQLite-Datei im App-Container, vorhandener synthetischer `start:demo`-Pfad, beide Zeitpläne explizit aus. Die App hat keinen veröffentlichten Port und nur ein internes Bridge-Netz ohne Gateway-Adresse zum Host; der dedizierte Proxy ist das einzige zusätzlich angeschlossene Mitglied. Bindung des Proxys im Linux-Gast auf `127.0.0.1:4156`; Colima muss genau diesen Port auf **macOS-Loopback** weiterleiten. Tailscale Serve terminiert HTTPS auf macOS und nutzt nur dieses Loopback-Ziel. Keine Route des gemeinsamen Factory-Caddy wird geändert.

## 2. Separater Aktivierungsschritt auf Studio

Vorher sicherstellen, dass `4156` auf macOS **und** in der Colima-VM frei ist und vorhandene Dienste unverändert bleiben. In den ersten beiden Ausgaben darf kein passender Listener stehen (der Exit 1 von `lsof`/`grep` ist dann erwartet). Serve darf keinen Eintrag für `8443` haben; das Skript prüft auch aktive Vordergrund-Konfigurationen und Funnel-Belegungen.

```bash
lsof -nP -iTCP:4156 -sTCP:LISTEN
colima ssh --profile factory -- ss -ltn | grep ':4156[[:space:]]'
tailscale serve status
bash scripts/studio-pr156.sh serve
```

Im Terminal ein **neues, nur für diese Vorschau** bestimmtes Passwort bei der verdeckten Abfrage setzen; keine bestehenden Zugangsdaten lesen oder wiederverwenden. Der Hash landet nur in der geschützten, temporären Konfiguration und danach im dedizierten Proxy und wird weder als Argument noch im Ergebnis ausgegeben. Serve läuft ohne `--bg` in der Skriptsitzung. Wenn der lokale Colima-Forward nicht die richtige 401-Challenge liefert, bricht das Skript ab und räumt auf; nicht auf `0.0.0.0` oder einen Direktport ausweichen. Bei einem Konflikt oder fehlender Unterstützung abbrechen, nicht den gemeinsamen Proxy oder eine andere Route umkonfigurieren.

**Adresse:** `https://<Studio-MagicDNS-Name>.ts.net:8443/`; die vollständige Adresse ohne Platzhalter druckt das Skript als `Vorschau-Kandidat`. `8443` ist unabhängig von den Factory-Slots. Das Skript beendet die Sitzung spätestens zwei Stunden nach dem Startversuch; beide Container haben zusätzlich ihren eigenen Laufzeittimer und keine Neustart-Policy.

## 3. Getrennte Studio-Betriebsabnahme

Aus einem zweiten Studio-Terminal gezielt nur SHA, Startzeit und Status ausgeben; zusätzlich im lokalen App-Startprotokoll auf `Next Ready` prüfen, ohne rohe Logs zu veröffentlichen:

```bash
docker --context colima-factory inspect sf-studio-pr156-app \
  --format 'sha={{index .Config.Labels "com.budricks.studio-pr156"}} start={{.State.StartedAt}} status={{.State.Status}} ports={{json .HostConfig.PortBindings}}'
docker --context colima-factory logs sf-studio-pr156-app 2>&1 | grep -m 1 'Ready in'
```

Vom **autorisierten MacBook**, `URL` auf den vom Skript gedruckten HTTPS-Kandidaten setzen. Zertifikatsprüfung nicht abschalten. Der erste Aufruf muss HTTP 401 mit Basic-Auth-Challenge ergeben, der zweite fragt das Preview-Passwort interaktiv ab (nicht in die Shell-History schreiben):

```bash
curl -q --noproxy '*' --max-time 10 -sS -D - -o /dev/null "$URL"
curl -q --noproxy '*' --max-time 10 -sS -L --user preview -o /dev/null -w 'HTTP %{http_code}\n' "$URL"
curl -q --noproxy '*' --max-time 5 -sS -o /dev/null -w 'HTTP %{http_code}\n' http://100.109.30.50:4156/
```

Der dritte Aufruf darf keine HTTP-Antwort liefern (Loopback-Backend nicht direkt von außen erreichbar). Die App hat keinen Host-Port; zusätzlich im gezielten Inspect `ports={}` oder `null` erwarten. Der zweite Curl-Aufruf belegt nur, dass der Proxy die App erreicht; ein 200 der App-Anmeldeseite reicht **nicht**. Im autorisierten HTTP-Client mit der synthetischen App-Sitzung eine geschützte Demo-Seite abrufen und HTTP 200 **mit erkennbar synthetischem Inhalt** bestätigen; Browser nur bei bestehender Demo-Freigabe. Keine echten Adapter-, Versand- oder Zeitplanaktionen auslösen. Nur Adresse, SHA, Startzeit, Status und synthetischen Nachweis ohne Zugangsdaten dokumentieren. Erst danach den veralteten PR156-Link durch den geprüften Link mit Ablaufhinweis (oder, falls gescheitert, durch „abgelaufen“) ersetzen. Keine A2–A7-Wiederholung.

## Rückbau

Im `serve`-Terminal `Ctrl-C`: Die dedizierte Tailscale-Serve-Sitzung endet, das Skript entfernt nur seine Proxy-/App-Container (inklusive SQLite-Datei) und Bridge. Prüfen, dass `tailscale serve status` die Route nicht mehr anzeigt und der externe Aufruf keine Demo mehr liefert. Falls eine getrennte Terminal-Sitzung nötig ist, gezielt dieses `serve`-Skript beenden und anschließend für übrig gebliebene, eindeutig markierte Docker-Objekte ausführen:

```bash
bash scripts/studio-pr156.sh down
```

Nicht `tailscale serve reset` oder den gemeinsamen Proxy anfassen. Nach einem regulären Abbau optional nur den vorbereiteten Image-Tag entfernen (kein Prune):

```bash
docker --context colima-factory image rm sf-studio-pr156:174f27ddf9eb3c27a714dac4a3f5b1e5e4197a19
```

Den PR156-Hinweis beim Abschalten als abgelaufen kennzeichnen; die Portnummer ist nach Ende der Sitzung keine Zusage einer Vorschau. Worker-Abnahme: Shell-Syntax, Dockerfile/Proxy-Konfiguration und Fixture-Tests (`scripts/studio-pr156.test.ts`), **kein** Studio-Zugriff oder Live-HTTP-Nachweis im Worker. Das Studio-Verfahren erfordert keinen Rollout oder Merge des Runner-Codes.
