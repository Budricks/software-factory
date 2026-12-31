# Software Factory

Eine Software Factory mit Claude Code, die rund um die Uhr auf deinem eigenen Server läuft.

Optional: Matt Pococks Workflow, siehe docs/pocock-workflow.md (Umbau aktiv in diesem Fork).

> 🖥️ **Server:** Die Factory läuft auf einem Linux-VPS. Getestet ist sie auf dem **Hostinger KVM 2** (2 CPU-Kerne, 8 GB RAM) mit der Vorlage „Ubuntu 24.04 mit Claude Code“.
> Server holen: **[hostinger.com/alexclaude](https://hostinger.com/alexclaude)**. Mit dem Code **`ALEXCLAUDE`** sparst du zusätzlich 10 %.
> Einrichtung Schritt für Schritt: **[docs/hostinger-vps-setup.md](docs/hostinger-vps-setup.md)**
>
> _Affiliate-Link: Wenn du darüber kaufst, bekomme ich eine Provision. Für dich ändert sich am Preis nichts, mit dem Code wird es günstiger._

**Du entscheidest, was gebaut wird. Die Factory baut es.**

1. Du schreibst lokal mit Claude Code die Spec (`/write-spec`), prüfst sie und pushst sie.
2. Du übergibst sie mit `/to-factory` an die Factory. Das legt ein GitHub Issue mit Label `factory` an, das auf die Spec zeigt.
3. Ein Agent auf deinem Server prüft die Spec und schreibt Testszenarien. Ein zweiter Agent entwickelt: Architektur, Umsetzung, Tests, Pull Request mit Belegen (Checks, Screenshots, getroffene Annahmen). Ein dritter, unabhängiger Agent nimmt das Ergebnis mit den Testszenarien ab, die der Entwickler nie gesehen hat. Ist etwas unklar, fragt die Factory im Issue nach und macht weiter, sobald du antwortest.
4. Du prüfst den Pull Request und mergst. **Gemergt wird immer von dir.**

Bugs gehen auch ohne Spec: Issue mit Label `factory` anlegen und beschreiben, was falsch ist und was du erwartest.

**Status auf dem Board:** Neu → In Prüfung → Rückfrage / Abgelehnt → Freigegeben → In Arbeit (Architektur · Umsetzung · Tests) → Abnahme → Review → Fertig, bei technischen Fehlern Fehlgeschlagen. Prüfung, Entwicklung und Abnahme sind getrennte Läufe in eigenen Containern: Neue Issues werden sofort geprüft, entwickelt wird, sobald ein Platz frei ist.

> 🚧 Erste Version, in aktiver Entwicklung.

> 🧩 **Optional: Matt Pococks Workflow.** Die Factory lässt sich mit einem Prompt auf den Entwicklungsworkflow und die Skills von [Matt Pocock](https://github.com/mattpocock/skills) umbauen (`/grill-with-docs` → `/to-spec` lokal, Tickets, Umsetzung und Review auf dem Server). Anleitung: **[docs/pocock-workflow.md](docs/pocock-workflow.md)**

## So funktioniert es

```
GitHub Issue (Label "factory")
        │
        ▼
Runner auf deinem Server ── prüft jede Minute die Issues
        │
        ▼
Eigener Docker-Container pro Issue
  └─ Claude Code + Playbook + Workflow-Skills
       Triage → Analyse → Umsetzung → Prüfung → Pull Request
        │
        ├─ unklar?  → Frage als Kommentar im Issue, wartet auf dich
        └─ fertig?  → Pull Request mit Checks + Screenshots
                          │
                          ▼
                    Du reviewst und mergst
```

- **Runner** (`runner/`): kleiner Dienst auf dem Server. Holt Issues, startet Container, setzt Labels und Board-Status. Schreibt selbst keinen Code.
- **Job-Image** (`image/`): Claude Code, GitHub CLI, git, Node und Chromium (für Tests und Screenshots).
- **Playbook** (`playbooks/factory.md`): die festen Regeln für jeden Lauf. Stages melden, bei Unklarheit fragen statt raten, Pflicht-Checks, nie selbst mergen.
- **Workflow** (`workflows/starter-kit/`): wie entwickelt wird. Standard ist der Workflow aus dem [AI Coding Starter Kit](https://github.com/AlexPEClub/ai-coding-starter-kit): `architecture → build → qa` auf Basis deiner Spec, mit getrennten Dateien pro Feature (`spec.md`, `design.md`, `qa-report.md`). Austauschbar, siehe [workflow.md](workflows/starter-kit/workflow.md).
- **Stack-Packs** (`workflows/starter-kit/stacks/`): Regeln für einen bestimmten Stack (z. B. `nextjs`, `supabase`). Welche gelten, steht in `docs/stack.md` des Projekts. Die Factory ist stack-unabhängig.
- **Lokale Skills** (`local-skills/`): `init` (Projekt aufsetzen inkl. Stack), `write-spec` (Spec im Interview erarbeiten), `to-factory` (an die Factory übergeben). Einmal pro Rechner installieren: `./scripts/install-local-skills.sh`.
- **Projekt-Vorlage**: [factory-template](https://github.com/AlexPEClub/factory-template), stack-unabhängig. Neues Projekt: `./scripts/new-project.sh mein-projekt`.

## Voraussetzungen

- Ein Linux-Server mit Ubuntu 24.04, mindestens 2 vCPU und 8 GB RAM
- Ein Claude-Abo (Pro, Max, Team oder Enterprise) **oder** ein Anthropic-API-Key
- Ein GitHub-Account

## Schnellstart

```bash
git clone https://github.com/AlexPEClub/software-factory.git /opt/software-factory
cd /opt/software-factory
./setup.sh
```

**Pflicht nach dem Bau: Lesbarkeitsprüfung des Job-Images als pwuser,** bevor die Factory startet. Auf dem Server prüfst du das gebaute Image direkt mit `docker run`: ohne Netz, schreibgeschützt, ohne Capabilities, als `pwuser`. Die Probe ist dieselbe wie im Check `nichts-unlesbar-fuer-pwuser` der Prüfdatei `checks/51.json`, der zweite Aufruf entspricht `factory-report-unbekannter-stand`. Der Studio-Prüfweg (`scripts/studio-image-check.sh`) gilt hier nicht: Er braucht den Docker-Kontext des Mac Studio und ein `linux/arm64`-Abbild und wird auf dem Server nie grün ([Anlass und Einzelheiten](studio-image-check.md#pflicht-nach-jedem-image-bau-lesbarkeit-als-pwuser)).

```bash
PROBE=$(cat <<'EOF'
bad=$(LC_ALL=C find "$@" \( ! -readable -o -type d ! -executable \) -print 2>&1); rc=$?; if [ "$rc" -ne 0 ] || [ -n "$bad" ]; then printf 'Unlesbar für Nutzer %s:\n%s\n' "$(id -un)" "$bad"; exit 1; fi; echo "Alles lesbar für Nutzer $(id -un) unter: $*"
EOF
)
docker run --rm --network none --read-only --cap-drop ALL --user pwuser --entrypoint bash software-factory-job:latest -c "$PROBE" lesbarkeit /factory /usr/local/bin; echo "Exit $?"
docker run --rm --network none --read-only --cap-drop ALL --user pwuser --entrypoint /usr/bin/env software-factory-job:latest -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp LC_ALL=C /usr/local/bin/factory-report unbekannt "Lesbarkeitsprobe ohne Netz und ohne gh-Zugang"; echo "Exit $?"
```

Erwartet: Der erste Aufruf gibt „Alles lesbar für Nutzer pwuser unter: /factory /usr/local/bin“ und `Exit 0` aus, der zweite „Unbekannter Stand 'unbekannt'. …“ und `Exit 2`. Alles andere ist Rot, etwa „Unlesbar für Nutzer pwuser:“ mit Pfaden, `Permission denied` oder ein anderer Exit-Code. Bei Rot nicht ausrollen: Die Factory nicht starten bzw. sofort anhalten (`systemctl stop software-factory`). Die Ausgabe nennt die betroffenen Pfade; Ursache beheben, `./setup.sh` erneut ausführen und beide Aufrufe wiederholen. Erst bei Grün die Factory starten.

Danach:
1. **Claude-Login:** auf deinem Rechner `claude setup-token` ausführen und den Token als `CLAUDE_CODE_OAUTH_TOKEN=...` in `/etc/software-factory/secrets.env` eintragen
2. **GitHub-Login** auf dem Server: `gh auth login -s project`
3. **Factory starten:** `systemctl restart software-factory`
4. **Auf deinem Rechner:** `./scripts/install-local-skills.sh`, dann `FACTORY_SERVER=root@DEINE-IP ./scripts/new-project.sh mein-projekt`. Legt das Repo aus der Vorlage an und bindet es samt Labels und Kanban-Board an die Factory an. Ein bestehendes Repo bindest du stattdessen auf dem Server mit `./scripts/add-repo.sh dein-name/dein-repo` an.
5. Im Projekt: Briefing in `docs/briefing.md` → `/init` → pro Feature `/write-spec` → `/to-factory`

Die ausführliche Schritt-für-Schritt-Anleitung (inkl. Server bei Hostinger): [docs/hostinger-vps-setup.md](docs/hostinger-vps-setup.md).

## Optional: einzelne Aufträge mit OpenAI

Standard bleibt **Claude**: Ohne Angabe läuft jeder Auftrag mit Claude Code wie oben beschrieben, und der Runner braucht weiterhin den Claude-Login.
Einzelne Aufträge können ausdrücklich mit einem freigegebenen OpenAI-Modell laufen (`factory-provider: openai` im Issue). Das ist ab Werk aus
und wird erst nach geprüfter Freigabe aktiviert. Auswahl, Schlüsseldatei, Grenzen, Kosten, Abbruch, Pause, Pilot, Rollout und Rückweg:
**[docs/openai-betrieb.md](docs/openai-betrieb.md)**, technische Einzelheiten: [docs/providers.md](docs/providers.md).

## Optional: unabhängige Prüfung mit Codex

Nach bestandener Abnahme kann Codex jeden Pull Request noch einmal unabhängig prüfen, nur lesend und ohne Netz für seine Befehle. Ab Werk ist das **aus**
(`codexStation.enabled: false`). Einspielen, Probe der Sperren, Befehlszeilen, Grenzen und Abschalten: **[docs/codex-pruefstation.md](docs/codex-pruefstation.md)**.

## Messen und verbessern

Jeder Lauf wird mit Dauer, Schritten und Ergebnis in `/var/lib/software-factory/metrics.jsonl` festgehalten. Auswertung auf dem Server:

```bash
factory-stats            # alles
factory-stats --tage 7   # letzte Woche
```

Weil jede Aufgabe denselben Ablauf durchläuft, siehst du so, ob eine Änderung am Playbook, an den Skills oder am Modell etwas bringt: Laufzeit pro Aufgabe, Anteil Rückfragen, wie oft die Abnahme beim ersten Mal besteht.

## Das Ziel-Repo

Die Factory liest `.factory/setup.json` im Ziel-Repo:

```json
{
  "install": "npm ci",
  "dev": "npm run dev -- -p $PORT",
  "checks": {
    "lint": "npm run lint",
    "typecheck": "npx tsc --noEmit",
    "test": "npm test",
    "build": "npm run build"
  }
}
```

`/init` legt sie passend zum Stack an. Braucht dein Stack eine andere Laufzeit als Node oder Python, ergänzt `/init` eine `.factory/Dockerfile`, die auf dem Factory-Image aufbaut. Sie beginnt mit `ARG BASE` und `FROM $BASE`; der Runner setzt `BASE` auf das konfigurierte Basis-Image (`image`). Ein einzelnes festes `FROM` (z. B. `FROM software-factory-job:latest`) ersetzt der Runner vor dem Bau durch das Basis-Image und meldet das im Log; mehrstufige Dockerfiles oder solche ohne `FROM` lehnt er ab. Der erste Lauf nach dem Rollout dieses Bauverfahrens baut jedes Projekt-Image einmal neu (bis zu 45 Minuten). Einzelheiten, Umstellung bestehender Projekte und Prüfung: [docs/projekt-image.md](docs/projekt-image.md).

## Claude-Abo: was ist erlaubt?

Die Factory startet die **unveränderte, offizielle Claude Code CLI** auf deinem eigenen Server. Angemeldet wird mit deinem eigenen Abo über `claude setup-token`, den Weg, den Anthropic für Skripte und CI dokumentiert ([Authentication](https://code.claude.com/docs/en/authentication)). Das Repo speichert oder teilt keine fremden Logins.

- Abo-Limits gelten für die Factory und deine normale Claude-Nutzung zusammen. Starte mit `maxParallel: 1–2`.
- Für Teams oder wenn du die Factory als Dienst für andere betreibst: `ANTHROPIC_API_KEY` verwenden ([Legal and Compliance](https://code.claude.com/docs/en/legal-and-compliance)).
- Stand: November 2026. Anthropic kann die Regeln ändern, prüf die verlinkte Doku.

## Sicherheit und Grenzen (Version 0.1)

- Jeder Lauf hat einen eigenen Container mit Speicher- und Prozesslimit. Standard: zwei Agent-Läufe gleichzeitig (`maxParallel: 2`), passend zu 8 GB RAM. Mehr Plätze nur nach Belastungsnachweis und Freigabe, siehe [docs/scheduler.md](docs/scheduler.md#start--und-rückwegkonfiguration).
- Antworten und Änderungswünsche nimmt die Factory nur von dir an (plus `allowedUsers`). Fremde Kommentare sieht der Agent nicht.
- Ein Bau zählt nur, wenn `factory-verify` auf genau dem gepushten Commit grün ist und die Spec unverändert bleibt. Besteht die Abnahme nach zwei Runden nicht, landet der PR mit „Abnahme nicht bestanden“ bei dir, nie als bestanden.
- Vorschauen laufen ohne Zugangsdaten, mit Passwort und mit Domain über HTTPS.
- Die Agents arbeiten mit deinem GitHub-Login. Für mehr Trennung: eigener GitHub-Account für die Factory oder ein Fine-grained Token, der nur deine Factory-Repos erreicht.
- Getestet: Ubuntu 24.04 auf Hostinger KVM 2, Next.js-Projekte. Weitere Stacks sind vorgesehen, aber noch nicht erprobt.

Tests für den Runner: `node --test --test-timeout=120000 runner/main.test.ts` (Node 22.6+, ohne GitHub und Docker; die Zeitgrenze je Test macht eine hängende Suite rot, statt sie endlos laufen zu lassen). Die vollständige Testreihe ist nur unter Linux zugesagt (Bash ≥ 4.4, UID 1001 oder root). Auf macOS bitte im Job-Image prüfen, siehe [docs/stack.md](docs/stack.md#unterstützte-testumgebung).

## Lizenz

MIT
