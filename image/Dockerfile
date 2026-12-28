# Job-Image: Jeder Factory-Job läuft in einem eigenen Container aus diesem Image.
# Enthält Claude Code, GitHub CLI, git, Node und einen Chromium für Screenshots/E2E-Tests.
FROM mcr.microsoft.com/playwright:v1.65.0-noble

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends git jq curl ca-certificates gnupg \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update -qq && apt-get install -y -qq gh \
 && rm -rf /var/lib/apt/lists/*

# Playwright als globales Paket (Browser sind im Basis-Image schon vorhanden)
RUN npm install -g playwright@1.65.0 && npm cache clean --force
ENV NODE_PATH=/usr/lib/node_modules

# Factory-Werkzeuge, Playbook und Workflow
COPY image/bin/ /usr/local/bin/
COPY image/entrypoint.sh image/claude-scrub.mjs image/setup-config.mjs /factory/
COPY image/preview.sh /factory/preview.sh
COPY image/improve.sh /factory/improve.sh
# OpenAI-Arbeiter (nur Node, keine Abhängigkeiten); Tests liegen bei, damit image/zugangstrennung-pruefen.sh sie im Image ausführen kann
COPY image/openai-worker/ /factory/openai-worker/
# Anweisungen je Phase/Bau-Schritt für den OpenAI-Arbeiter (ohne Claude-Slash-Commands), vom Entrypoint zusammengestellt
COPY image/openai/ /factory/openai/
COPY playbooks/factory.md /factory/playbook.md
COPY playbooks/improve.md /factory/improve.md
COPY workflows/ /factory/workflows/
# Rechte fest setzen statt die Plattenrechte des Bau-Rechners zu übernehmen (COPY behält sie, #51): alles lesbar, Ordner betretbar,
# Skripte für alle ausführbar. Ein reines chmod +x ließ 600/700-Dateien für pwuser unlesbar (factory-report 711).
# Auch der Zielordner /usr/local/bin selbst (nicht rekursiv), falls COPY die Rechte des Quellordners (700) übernimmt.
RUN chmod -R a+rX /factory /usr/local/bin/factory-* \
 && chmod a+rx /usr/local/bin \
 && chmod a+rx /usr/local/bin/factory-* /factory/entrypoint.sh /factory/preview.sh /factory/improve.sh

# Claude Code als normaler Nutzer installieren (offizieller Installer)
USER pwuser
ENV HOME=/home/pwuser
RUN curl -fsSL https://claude.ai/install.sh | bash
# Python-Projekte: uv (verwaltet Python-Versionen und Pakete selbst)
RUN curl -LsSf https://astral.sh/uv/install.sh | sh
ENV PATH=/home/pwuser/.local/bin:$PATH
# Matt Pococks Skills (github.com/mattpocock/skills, MIT-Lizenz), fester Stand für reproduzierbare Läufe.
# Aktualisieren: Commit-Hash ändern und das Image neu bauen (factory-rollout).
ARG MATT_SKILLS_REF=d65391149dbb5fe76478e76fa8d5122b2aa5a70e
RUN git clone -q https://github.com/mattpocock/skills /tmp/mps \
 && git -C /tmp/mps checkout -q "$MATT_SKILLS_REF" \
 && mkdir -p /home/pwuser/.claude/skills \
 && for d in /tmp/mps/skills/engineering/*/ /tmp/mps/skills/productivity/*/ /tmp/mps/skills/misc/*/; do cp -r "$d" /home/pwuser/.claude/skills/; done \
 && cp /tmp/mps/LICENSE /home/pwuser/.claude/skills/LICENSE-mattpocock-skills \
 && rm -rf /tmp/mps

# Claude wartet im Druckmodus auf Hintergrund-Agenten statt sie nach 10 Minuten abzubrechen (Abbruch PROJ-1, Budricks/entscheidungs-eingang#2, 29.11.2026). Die Job-Zeitgrenze der Factory bleibt der Schutz.
ENV CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0

# Bau-Commit der Factory als OCI-Label (#120). Bau mit --build-arg FACTORY_REVISION=$(git rev-parse HEAD); ohne Argument
# steht "unbekannt". Der Runner vergleicht das Label beim Start mit seinem Code-Stand (runner:started, runner:warning).
# Bewusst am Ende, damit ein neuer Commit die Schichten darüber nicht neu baut.
ARG FACTORY_REVISION=unbekannt
LABEL org.opencontainers.image.revision=$FACTORY_REVISION

WORKDIR /work
ENTRYPOINT ["/factory/entrypoint.sh"]
