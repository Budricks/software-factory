#!/usr/bin/env bash
# Startet einen Factory-Job: Repo holen, Branch auschecken, Agent (Claude Code oder OpenAI-Arbeiter) mit Playbook laufen lassen.
# Erwartet: REPO, ISSUE, BRANCH, MODEL, WORKFLOW, GH_TOKEN, /work/prompt.md (vom Runner geschrieben) und den Zugang des Anbieters:
#   PROVIDER=claude (Standard): CLAUDE_CODE_OAUTH_TOKEN oder ANTHROPIC_API_KEY, Container läuft als pwuser.
#   PROVIDER=openai: OPENAI_API_KEY, Container läuft als root mit nur SETUID/SETGID (Zugangstrennung, docs/providers.md):
#     Nur der API-Prozess (Arbeiter) läuft als root und bekommt den Schlüssel per stdin; Vorbereitung und alle Werkzeuge
#     laufen als pwuser ohne Schlüssel in Umgebung, Argumenten oder Dateien.
set -euo pipefail

log() { echo "[factory] $*"; }

: "${REPO:?}" "${ISSUE:?}" "${BRANCH:?}"

PROVIDER="${PROVIDER-claude}"
WORK_DIR="${FACTORY_WORK:-/work}"
ENTRYPOINT_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
# Rechteabgabe an den Werkzeugnutzer. Nur als root möglich und nötig (OpenAI-Lauf); sonst läuft alles schon als pwuser.
if [ "$(id -u)" = 0 ]; then
  DROP=(setpriv --reuid=pwuser --regid=pwuser --init-groups --inh-caps=-all --no-new-privs --)
else
  DROP=()
fi
# Fehlermeldung an die Fehlerdatei des Laufs anhängen (als Werkzeugnutzer: root darf in /work nicht schreiben)
append_err() { printf '%s\n' "$2" | "${DROP[@]}" tee -a "$WORK_DIR/$1" >/dev/null 2>&1 || true; }
reject_provider() {
  echo "[factory] $2" >&2
  append_err "$1" "$2"
  exit 3
}

# Anbieter dieses Laufs (vom Runner bestätigt). Nicht gesetzt = Claude wie bisher. Alles andere wird abgelehnt,
# bevor irgendetwas startet: kein stiller Wechsel zu Claude. Die Meldung landet in der Fehlerdatei, die der Runner auswertet.
case "$PROVIDER" in
  claude|openai) ;;
  *) reject_provider claude.err "Unbekannter Anbieter '$(printf '%s' "$PROVIDER" | tr -cd 'a-zA-Z0-9._-' | cut -c1-40)'. Erlaubt: claude, openai. Der Lauf wird abgebrochen." ;;
esac

# ---------- OpenAI: Schlüssel vom Rest trennen ----------
# Stufe 1: Schlüssel aus der Umgebung auf fd 3 legen und den Entrypoint ohne ihn neu starten. Danach steht er in keiner
# Prozessumgebung mehr (/proc/<pid>/environ zeigt die Startumgebung; die des Neustarts enthält ihn nicht).
if [ "${FACTORY_EXTRA:-}" = 1 ]; then
  [ "$PROVIDER" = openai ] && [ "$(id -u)" != 0 ] && [ -z "${OPENAI_API_KEY:-}" ] && [ -z "${FACTORY_STAGE:-}" ] || exit 1
elif [ "$PROVIDER" = openai ] && [ -z "${FACTORY_STAGE:-}" ]; then
  [ -n "${OPENAI_API_KEY:-}" ] || reject_provider openai.err "OpenAI-Schlüssel fehlt im Job (OPENAI_API_KEY). Der Lauf wird abgebrochen, ohne auf Claude auszuweichen."
  exec 3< <(printf '%s\n' "$OPENAI_API_KEY")
  exec env -u OPENAI_API_KEY FACTORY_STAGE=openai bash "$0" "$@"
fi
# Stufe 2 (root): Schlüssel nur in einer Shell-Variable, Vorbereitung als pwuser, dann der Arbeiter als einziger root-Prozess.
if [ "$PROVIDER" = openai ] && [ "${FACTORY_STAGE:-}" = openai ]; then
  OPENAI_KEY=""
  IFS= read -r OPENAI_KEY <&3 || true
  exec 3<&-
  unset OPENAI_API_KEY
  [ -n "$OPENAI_KEY" ] || reject_provider openai.err "OpenAI-Schlüssel fehlt im Job (OPENAI_API_KEY). Der Lauf wird abgebrochen."
  TEST_MODE="${OPENAI_WORKER_TEST_MODE:-}"
  if [ "$(id -u)" != 0 ] && [ "$TEST_MODE" != 1 ]; then
    reject_provider openai.err "OpenAI-Lauf braucht root im Container (docker run --user 0:0), sonst ist der Schlüssel nicht von den Werkzeugen getrennt. Der Lauf wird abgebrochen."
  fi
  if [ "$(id -u)" = 0 ]; then
    export HOME=/home/pwuser USER=pwuser
    WRAPPER='["setpriv","--reuid=pwuser","--regid=pwuser","--init-groups","--inh-caps=-all","--no-new-privs","--"]'
    FILE_USER=(--file-user pwuser)
  else
    WRAPPER='[]'; FILE_USER=()   # Testbetrieb ohne root: keine UID-Trennung, nur gefilterte Umgebung
  fi
  WORKFLOW="${WORKFLOW:-starter-kit}"
  PLAYBOOK="/factory/workflows/$WORKFLOW/playbook.md"
  [ -f "$PLAYBOOK" ] || PLAYBOOK=/factory/playbook.md
  WORKER="$(dirname "$0")/openai-worker/main.ts"
  EXTRA=()
  if [ "$TEST_MODE" = 1 ]; then
    [ -n "${FACTORY_PLAYBOOK:-}" ] && PLAYBOOK="$FACTORY_PLAYBOOK"
    [ -n "${OPENAI_BASE_URL:-}" ] && EXTRA+=(--base-url "$OPENAI_BASE_URL")
    # Ersatz für den /scenarios-Mount im Nachbau-Test (gesetzt nur, wenn der Lauf ihn laut docker-Argumenten hätte)
    EXTRA+=(--pass-env FACTORY_SCENARIOS)
  fi

  # Grenzen aus der Config (Runner: OPENAI_LIMITS, JSON, runner/limits.ts). jq prüft Typ und Wert (ganze Zahlen) und
  # erzeugt die Optionen als einzelne Zeilen; nichts davon wird als Shell-Code ausgewertet. Ungültig → Abbruch vor dem Start.
  LIMIT_ARGS=()
  if [ -n "${OPENAI_LIMITS:-}" ]; then
    LIMITS_OUT=$(printf '%s' "$OPENAI_LIMITS" | jq -r '
      def n(min): if type == "number" and . == floor and . >= min and . <= 1000000000 then . else error("ungültiger Wert") end;
      if type != "object" then error("kein Objekt") else . end
      | to_entries[]
      | .key as $k | (.value | n(if $k == "maxRetries" then 0 else 1 end)) as $v
      | if $k == "maxSteps" then "--max-steps", $v
        elif $k == "maxDurationMinutes" then "--max-duration-s", $v * 60
        elif $k == "toolTimeoutMinutes" then "--tool-timeout-s", $v * 60
        elif $k == "maxToolOutputChars" then "--max-tool-output", $v
        elif $k == "maxTotalTokens" then "--max-tokens", $v
        elif $k == "maxRetries" then "--max-retries", $v
        else error("unbekannte Grenze") end' 2>/dev/null) \
      || reject_provider openai.err "Ungültige Grenzen in OPENAI_LIMITS (erwartet: JSON-Objekt mit ganzen Zahlen, siehe docs/openai-betrieb.md). Der Lauf wird abgebrochen."
    [ -z "$LIMITS_OUT" ] || mapfile -t LIMIT_ARGS <<< "$LIMITS_OUT"
  fi

  set +e
  "${DROP[@]}" env FACTORY_STAGE=prepare bash "$0"; CODE=$?
  set -e
  [ $CODE -eq 0 ] || { append_err openai.err "Vorbereitung des Repos fehlgeschlagen (Exit-Code $CODE)."; exit $CODE; }

  # Anweisungen für den Arbeiter (#11): keine Slash-Commands/Skills/Sub-Agents, sondern ausdrückliche Schritte je Phase
  # (image/openai/). Auftrag = prompt.md + Phasenanweisung; Instruktionen = Playbook + OpenAI-Zusatz.
  # Bau im Workflow pocock: ein Lauf mit ausdrücklicher Schrittfolge (statt mehrerer Claude-Aufrufe).
  export PHASE="${PHASE:-build}"
  if [ -f "$WORK_DIR/stack-prep-question" ]; then "${DROP[@]}" rm -- "$WORK_DIR/stack-prep-question"; exit 0; fi
  FACTORY_DEFAULT_BRANCH=$(head -n 1 "$WORK_DIR/default-branch" 2>/dev/null | tr -cd 'a-zA-Z0-9._/-')
  [ -n "$FACTORY_DEFAULT_BRANCH" ] || { append_err openai.err "Standard-Branch des Repos unbekannt. Der Lauf wird abgebrochen."; exit 1; }
  export FACTORY_DEFAULT_BRANCH
  export FACTORY_BASE_BRANCH="${FACTORY_BASE_BRANCH:-$FACTORY_DEFAULT_BRANCH}"
  FACTORY_BASE_SHA=$(sed -n '2p' "$WORK_DIR/run-basis")
  export FACTORY_BASE_SHA
  OPENAI_DIR="$(dirname "$0")/openai"
  case "$PHASE" in
    check) STEP_FILE=check.md ;;
    accept) STEP_FILE=accept.md ;;
    *) if [ "$WORKFLOW" = pocock ]; then STEP_FILE=build-pocock.md; else STEP_FILE=build.md; fi ;;
  esac
  { cat "$WORK_DIR/prompt.md"; printf '\n\n'
    sed -e "s|\$FACTORY_DEFAULT_BRANCH|$FACTORY_DEFAULT_BRANCH|g" -e "s|\$ISSUE|$ISSUE|g" "$OPENAI_DIR/$STEP_FILE"
  } | "${DROP[@]}" tee "$WORK_DIR/openai-auftrag.md" >/dev/null
  { cat "$PLAYBOOK"; printf '\n'; cat "$OPENAI_DIR/zusatz.md"; } | "${DROP[@]}" tee "$WORK_DIR/openai-anweisungen.md" >/dev/null

  log "Starte OpenAI-Arbeiter ($MODEL, Phase: $PHASE, Workflow: $WORKFLOW, Schritte: $STEP_FILE) für $REPO#$ISSUE auf $BRANCH"
  set +e
  printf '%s\n' "$OPENAI_KEY" | node --experimental-strip-types --no-warnings "$WORKER" \
    --model "$MODEL" --prompt-file "$WORK_DIR/openai-auftrag.md" --instructions-file "$WORK_DIR/openai-anweisungen.md" --work-dir "$WORK_DIR/repo" \
    --result-file "$WORK_DIR/openai-result.json" --log-file "$WORK_DIR/openai.jsonl" \
    --tool-wrapper "$WRAPPER" "${FILE_USER[@]}" "${EXTRA[@]}" "${LIMIT_ARGS[@]}" \
    --pass-env GH_TOKEN --pass-env REPO --pass-env ISSUE --pass-env BRANCH --pass-env MODEL --pass-env WORKFLOW \
    --pass-env PHASE --pass-env MODE --pass-env PROVIDER --pass-env FACTORY_WORK --pass-env NODE_PATH \
    --pass-env PLAYWRIGHT_BROWSERS_PATH --pass-env FACTORY_DEFAULT_BRANCH --pass-env FACTORY_BASE_BRANCH \
    --pass-env FACTORY_BASE_SHA --pass-env FACTORY_STACK_PREDECESSOR --key-stdin \
    2> >("${DROP[@]}" tee -a "$WORK_DIR/openai.err" >&2)
  CODE=${PIPESTATUS[1]}
  set -e
  OPENAI_KEY=""
  log "OpenAI-Arbeiter beendet mit Exit-Code $CODE"
  exit $CODE
fi

if [ "${FACTORY_EXTRA:-}" != 1 ]; then MODEL="${MODEL:-opus}"; fi
export PHASE="${PHASE:-build}"   # check = prüfen, build = entwickeln, accept = unabhängige Abnahme
WORKFLOW="${WORKFLOW:-starter-kit}"

# Workflow-Skills als Nutzer-Skills bereitstellen (landen nicht im Ziel-Repo)
mkdir -p "$HOME/.claude/skills"
if [ -d "/factory/workflows/$WORKFLOW/skills" ]; then
  cp -r "/factory/workflows/$WORKFLOW/skills/." "$HOME/.claude/skills/"
fi

gh auth setup-git >/dev/null
GH_LOGIN=$(gh api user --jq .login)
GH_ID=$(gh api user --jq .id)
git config --global user.name "$GH_LOGIN (Software Factory)"
git config --global user.email "${GH_ID}+${GH_LOGIN}@users.noreply.github.com"
git config --global init.defaultBranch main

cd "$WORK_DIR"
rm -f -- stack-prep-question
# Unveröffentlichte Änderungen eines früheren Laufs bleiben unberührt.
if [ "${FACTORY_EXTRA:-}" = 1 ]; then cd "$(mktemp -d)"; fi
if [ ! -d repo/.git ]; then
  log "Klone $REPO"
  gh repo clone "$REPO" repo -- --quiet
fi
cd repo
DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)
BASE_BRANCH="${FACTORY_BASE_BRANCH:-$DEFAULT_BRANCH}"
# Lokale Tracking-Refs können nach einem engen Clone veraltet sein.
# Nur eine bestätigte Abwesenheit des Kartenzweigs erlaubt den Start auf der Basis.
branch_ref="refs/heads/$BRANCH"
remote_head=""
if advertised=$(git ls-remote --exit-code --heads origin "$branch_ref"); then
  remote_head=${advertised%%$'\t'*}
else
  ref_status=$?
  if [ "$ref_status" != 2 ] || { [ "$PHASE" = accept ] && [[ "${MODE:-}" == retry || "${MODE:-}" == rework ]]; }; then
    log "Kartenzweig konnte nicht bestätigt werden."
    exit "$ref_status"
  fi
fi
fetch_refs=("+refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH")
if [ -n "$remote_head" ] && [ "$BRANCH" != "$BASE_BRANCH" ]; then
  fetch_refs+=("+$branch_ref:refs/remotes/origin/$BRANCH")
fi
git fetch --quiet origin "${fetch_refs[@]}"
BASE_SHA=$(git rev-parse --verify "refs/remotes/origin/$BASE_BRANCH^{commit}")
if [ -n "${FACTORY_BASE_SHA:-}" ] && [ "$BASE_SHA" != "$FACTORY_BASE_SHA" ]; then
  log "Basiszweig $BASE_BRANCH hat sich vor dem Checkout geändert ($FACTORY_BASE_SHA → $BASE_SHA)."
  exit 1
fi
log "Basiszweig: $BASE_BRANCH · Basis-SHA: $BASE_SHA"
printf '%s\n%s\n' "$BASE_BRANCH" "$BASE_SHA" > "$WORK_DIR/run-basis"
if [[ "${MODE:-}" == retry || "${MODE:-}" == rework ]] && [ "$PHASE" = build ]; then
  work_status=$(git status --porcelain --untracked-files=normal)
  if [ -n "$work_status" ]; then
    log "Wiederanlauf angehalten: Der Arbeitsbaum enthält unveröffentlichte Änderungen."
    exit 1
  fi
  # Ein vor dem Push abgebrochener Job kann einen sauberen Baum mit lokalen Commits haben.
  if local_head=$(git rev-parse --verify --quiet "refs/heads/$BRANCH^{commit}"); then
    if ! git merge-base --is-ancestor "$local_head" "${remote_head:-$BASE_SHA}"; then
      git update-ref "refs/factory/retry-backup/$BRANCH/$local_head" "$local_head"
    fi
  fi
fi
if [ -n "$remote_head" ]; then
  fetched_head=$(git rev-parse --verify "refs/remotes/origin/$BRANCH^{commit}")
  if [ "$fetched_head" != "$remote_head" ]; then
    log "Kartenzweig hat sich während der Vorbereitung geändert."
    exit 1
  fi
  git checkout --quiet -B "$BRANCH" "origin/$BRANCH"
  [ "$(git rev-parse --verify HEAD)" = "$fetched_head" ] || exit 1
  # Die Abnahme startet immer mit genau dem gepushten Stand, ohne Reste früherer Läufe
  if [ "$PHASE" = "accept" ]; then git reset --quiet --hard "origin/$BRANCH" && git clean -ffdxq; fi
  if [ "$PHASE" != "check" ] && [ -n "${FACTORY_STACK_PREDECESSOR:-}" ] && ! git merge-base --is-ancestor "$BASE_SHA" HEAD; then
    factory-report question "Stapelbasis fehlt im Folge-Zweig" --question "Der gepushte Folge-Zweig enthält $BASE_BRANCH ($BASE_SHA) nicht. A (empfohlen): Aktuelle Basis konfliktfrei in den Folge-Zweig übernehmen, dann antworten. B: Karte stehen lassen und Stapel manuell klären."
    [ "$PROVIDER" != openai ] || : > "$WORK_DIR/stack-prep-question"
    exit 0
  fi
elif [ "$BASE_BRANCH" = "$DEFAULT_BRANCH" ]; then
  # Der Standard-Checkout richtet wie bisher das Tracking des Remote-Zweigs ein.
  git checkout --quiet -B "$BRANCH" "origin/$DEFAULT_BRANCH"
else
  git checkout --quiet -B "$BRANCH" "$BASE_SHA"
fi
export FACTORY_BASE_BRANCH="$BASE_BRANCH" FACTORY_BASE_SHA="$BASE_SHA"

if [ "${FACTORY_EXTRA:-}" = 1 ]; then
  export FACTORY_WORK="$WORK_DIR" WORKFLOW
  exec node "$ENTRYPOINT_DIR/openai-worker/extra.mjs"
fi

# Abhängigkeiten installieren (zum Entwickeln und für die Abnahme nötig)
if [ "$PHASE" != "check" ]; then
  SETUP=$(node "$ENTRYPOINT_DIR/setup-config.mjs")
  if [ -n "$SETUP" ] || [ -f .factory/setup.json ]; then
    if [ -n "$SETUP" ]; then
      INSTALL=$(jq -r '.install // empty' <<<"$SETUP")
    else
      INSTALL=$(jq -r '.install // empty' .factory/setup.json)
    fi
    if [ -n "$INSTALL" ]; then
      log "Setup: $INSTALL"
      bash -lc "$INSTALL" > "$WORK_DIR/setup.log" 2>&1 || log "Setup fehlgeschlagen (siehe $WORK_DIR/setup.log), der Agent kümmert sich"
    fi
  fi
fi

export FACTORY_DEFAULT_BRANCH="$DEFAULT_BRANCH"
# OpenAI-Vorbereitung (als pwuser) endet hier; den Arbeiter startet Stufe 2 oben (sie braucht den Standard-Branch)
if [ "$PROVIDER" = openai ]; then
  printf '%s\n' "$DEFAULT_BRANCH" > "$WORK_DIR/default-branch"
  exit 0
fi
MODE="${MODE:-new}"

# Playbook: eigenes pro Workflow, sonst das allgemeine
PLAYBOOK="/factory/workflows/$WORKFLOW/playbook.md"
[ -f "$PLAYBOOK" ] || PLAYBOOK=/factory/playbook.md

# Kostengrenze je Lauf in USD (#55, Config maxRunCostUsd, vom Runner als FACTORY_MAX_RUN_COST_USD). Nicht gesetzt = aus:
# Dann bekommt kein Aufruf eine Grenze und der Ablauf ist wie bisher. Nur eine positive, endliche Zahl gilt als Grenze;
# alles andere wird gemeldet und nie als Grenze verwendet.
BUDGET=""
BUDGET_ARGS=()   # --max-budget-usd <Restbudget> für den nächsten Aufruf (leer ohne Grenze)
BUDGET_STOP=""   # Schritt bzw. Phase, in dem oder vor dem die Grenze erreicht wurde
if [ -n "${FACTORY_MAX_RUN_COST_USD+x}" ]; then
  BUDGET=$(jq -rn --arg v "$FACTORY_MAX_RUN_COST_USD" \
    '$v | select(test("^[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$")) | tonumber | select(isinfinite | not) | select(. > 0 and . < 1e300)' 2>/dev/null || true)
  [ -n "$BUDGET" ] || log "Warnung: Kostengrenze (FACTORY_MAX_RUN_COST_USD) ist ungültig und wird ignoriert; der Lauf hat keine Kostengrenze." >&2
fi

# claude.jsonl zeilenweise lesen (#88): Nur Zeilen mit einem JSON-Objekt zählen. Eine abgeschnittene oder eingestreute
# Textzeile wird übersprungen, statt die ganze Auswertung (jq -s) scheitern zu lassen; run_step benennt sie als Lücke.
jsonl() { jq -R -c 'fromjson? | objects' "$@"; }
# Anzahl unlesbarer Zeilen (weder leer noch ein JSON-Objekt) auf der Standardeingabe
unreadable_lines() { jq -R -n '[inputs | select(test("\\S")) | [fromjson? | objects] | select(length == 0)] | length'; }

# Bisherige Kosten dieses Laufs: Summe der Schrittzeilen (je Schritt schon der höchste Wert, siehe run_step),
# ohne Schrittzeilen der höchste Wert der Ergebniszeilen (kumuliert, #87)
spent_usd() {
  jsonl "$WORK_DIR/claude.jsonl" | jq -s '[.[] | select(.type == "factory-step") | .reported.total_cost_usd | numbers] as $s
    | if ($s | length) > 0 then $s | add else ([.[] | select(.type == "result") | .total_cost_usd | numbers] | max // 0) end' \
    2>/dev/null || echo 0
}

# Vor einem Aufruf: Restbudget als --max-budget-usd setzen. Rückgabe 1 = Budget aufgebraucht, der Aufruf startet nicht.
budget_before() {
  BUDGET_ARGS=()
  [ -n "$BUDGET" ] || return 0
  local left
  left=$(jq -rn --argjson limit "$BUDGET" --argjson spent "$(spent_usd)" \
    '($limit - $spent) * 1000000 | floor / 1000000 | select(. > 0)' 2>/dev/null || true)
  if [ -z "$left" ]; then BUDGET_STOP="$1"; return 1; fi
  BUDGET_ARGS=(--max-budget-usd "$left")
}

# Nach einem Aufruf: Hat Claude wegen der Grenze abgebrochen? Rückgabe 0 = ja (Schritt bzw. Phase gemerkt).
budget_cut() {
  [ -n "$BUDGET" ] || return 1
  local sub
  sub=$(jsonl "$WORK_DIR/claude.jsonl" | jq -rs '[.[] | select(.type == "result")] | last | .subtype // empty' 2>/dev/null || true)
  [ "$sub" = error_max_budget_usd ] || return 1
  BUDGET_STOP="$1"
}

# Grenze erreicht: Rückfrage mit Kosten bis hier und Phase bzw. Schritt, außer der Agent hat schon einen Endstand gemeldet.
# Kein Fehlschlag und kein automatischer Neustart: weiter geht es erst mit der Antwort des Menschen.
budget_question() {
  [ -n "$BUDGET_STOP" ] || return 0
  reported_end && return 0
  local spent phase_name
  spent=$(jq -rn --argjson s "$(spent_usd)" '$s * 10000 | round / 10000')
  case "$PHASE" in check) phase_name="Prüfung" ;; accept) phase_name="Abnahme" ;; *) phase_name="Bau" ;; esac
  log "Kostengrenze erreicht ($spent USD, Phase $phase_name, Schritt $BUDGET_STOP)"
  factory-report question "Die Kostengrenze dieses Laufs (maxRunCostUsd: $BUDGET USD) ist erreicht. Kosten bis hier: $spent USD. Phase: $phase_name, Schritt: $BUDGET_STOP. Der Lauf wurde kontrolliert angehalten, es startet kein weiterer Schritt." \
    --question "Wie soll es weitergehen? Antworte hier im Issue, z. B. ob die Factory mit dem bisherigen Stand weitermachen soll (die Grenze gilt dann für den neuen Lauf erneut) oder ob du den Auftrag anpasst." >/dev/null \
    || log "Rückfrage zur Kostengrenze konnte nicht gemeldet werden" >&2
}

# Ein Claude-Code-Aufruf. Alle Aufrufe eines Laufs landen hintereinander in $WORK_DIR/claude.jsonl.
run_claude() {
  local cmd=(claude)
  if [ "${FACTORY_ACCESS_CASCADE:-}" = 1 ]; then cmd=(node "$ENTRYPOINT_DIR/claude-scrub.mjs"); fi
  # Print-Modus liest den Auftrag als Text bis EOF, nie vom stdin des Containers. printf ist ein Bash-Builtin.
  "${cmd[@]}" -p \
    --append-system-prompt-file "$PLAYBOOK" \
    --add-dir "/factory/workflows" \
    --model "$MODEL" \
    --dangerously-skip-permissions \
    --output-format stream-json --verbose \
    ${BUDGET_ARGS[@]+"${BUDGET_ARGS[@]}"} \
    >> "$WORK_DIR/claude.jsonl" 2>> "$WORK_DIR/claude.err" < <(printf '%s' "$1")
}

# Uhrzeit in Millisekunden seit 1970 (leer, wenn die Uhr nicht lesbar ist)
now_ms() { date +%s%3N 2>/dev/null; }

# Ein Schritt: ein Claude-Aufruf plus eine Schrittzeile in claude.jsonl (Bau im Workflow pocock bzw. Einzelaufruf „aufruf“).
# Die Schrittzeile {"type":"factory-step","step":…,"reported":…} trägt die Ergebniszeile dieses Aufrufs
# (null, wenn der Aufruf keine geliefert hat). Daraus bildet die Gesamtzeile Summen und die Lückenangabe je Schritt.
# Schreibt ein Aufruf mehrere Ergebniszeilen (Hintergrund-Agenten laufen nach, Werte kumuliert), kommen Kosten und Tokens
# (total_cost_usd, modelUsage, usage) aus der Zeile mit dem höchsten total_cost_usd (#87): Die CLI sagt steigende Werte nicht zu,
# eine nachlaufende Zeile mit kleinerem Wert darf den Schritt nicht verbilligen. Bei gleichem Höchstwert zählt die spätere Zeile;
# hat keine Zeile einen Wert, die letzte. Ergebnistext und Fehlerstatus (result, is_error, subtype) bleiben aus der letzten Zeile.
# Dauer und Runden (duration_ms, num_turns) gelten dagegen je Runde (nicht kumuliert): Die Schrittzeile trägt ihre Summe über alle
# Ergebniszeilen des Schritts (#90), null, sobald eine Ergebniszeile das Feld nicht als Zahl meldet (nie stillschweigend zu klein).
# Unlesbare Zeilen (#88) werden übersprungen; ihre Anzahl steht dann als "unreadable" in der Schrittzeile (nie ihr Inhalt),
# ohne unlesbare Zeilen fehlt das Feld (Schrittzeile wie bisher).
# Wanduhr und Runden (#112): wallMs ist Ende minus Start des Claude-Aufrufs in Millisekunden (null, wenn die Uhr nicht lesbar war
# oder zurückgesprungen ist, also Ende vor Start), rounds die Zahl der Ergebniszeilen dieses Aufrufs (0 ohne Ergebniszeile, null,
# wenn die Auswertung scheitert und nur die Ersatzzeile geschrieben wird: unbekannt ist nicht 0). Beides steht neben "reported", nur Zahlen.
run_step() {
  local step="$1" from code bad start end wall=null
  from=$(wc -l < "$WORK_DIR/claude.jsonl")
  start=$(now_ms)
  run_claude "$2"; code=$?
  end=$(now_ms)
  # Wanduhr (date) statt monotoner Uhr: Ein Uhrsprung kann Ende vor Start legen; eine negative Dauer gilt als unbekannt (null)
  if [[ "$start" =~ ^[0-9]+$ && "$end" =~ ^[0-9]+$ ]] && (( end >= start )); then wall=$((end - start)); fi
  bad=$(tail -n +"$((from + 1))" "$WORK_DIR/claude.jsonl" | unreadable_lines 2>/dev/null || echo 0)
  tail -n +"$((from + 1))" "$WORK_DIR/claude.jsonl" | jsonl | jq -s -c --arg step "$step" --argjson bad "${bad:-0}" --argjson wall "$wall" \
    '[.[] | select(.type == "result")] as $r
    | def summeRunden(f): if any($r[]; (f | type) != "number") then null else $r | map(f) | add end;
    (reduce ($r[] | select(.total_cost_usd | type == "number")) as $x (null;
        if . == null or $x.total_cost_usd >= .total_cost_usd then $x else . end)) as $top
    | {type: "factory-step", step: $step, reported: ($r | last
        | if . == null or $top == null then .
          else del(.total_cost_usd, .modelUsage, .usage)
            + ($top | with_entries(select(.key == "total_cost_usd" or .key == "modelUsage" or .key == "usage"))) end
        | if . == null then . else .duration_ms = summeRunden(.duration_ms) | .num_turns = summeRunden(.num_turns) end),
        wallMs: $wall, rounds: ($r | length)}
      + (if $bad > 0 then {unreadable: $bad} else {} end)' \
    >> "$WORK_DIR/claude.jsonl" 2>/dev/null \
    || jq -n -c --arg step "$step" --argjson bad "${bad:-0}" --argjson wall "$wall" \
      '{type: "factory-step", step: $step, reported: null, wallMs: $wall, rounds: null}
        + (if $bad > 0 then {unreadable: $bad} else {} end)' >> "$WORK_DIR/claude.jsonl"
  return $code
}

# Eine Gesamtzeile für den Runner: Kosten, Schritte und Dauer aller Aufrufe zusammen, aus den Schrittzeilen (run_step).
# Gilt für den Bau im Workflow pocock (ein Schritt je Skill) und für Einzelaufrufe (ein Schritt „aufruf“, #86): Die Regeln stehen
# nur hier, und der Runner liest nur diese eine kompakte letzte Zeile (claude.jsonl liest er nur als Tail).
# Je Schritt zählt eine Ergebniszeile (die von run_step gewählte, höchster Wert #87): Laufen Hintergrund-Agenten nach, schreibt ein
# Aufruf mehrere Ergebniszeilen, und total_cost_usd und modelUsage sind darin kumuliert (Summe über alle Zeilen = Mehrfachzählung).
# usage gilt dagegen nur für die letzte Runde und ist deshalb kein Ersatz: Tokens kommen je Schritt aus modelUsage dieser Zeile, über alle Modelle
# summiert. Ein Feld ist in der Summe nur gesetzt, wenn jeder Schritt es meldet, sonst null (unbekannt, nie 0).
# usageGaps: je Schritt ohne vollständige Verbrauchsangabe nur Schrittname und fehlende Feldnamen, nie Inhalte;
# "unreadableLines", wenn run_step im Schritt unlesbare Zeilen übersprungen hat (#88).
# duration_ms und num_turns sind die Summen der Schrittzeilen, also über alle Runden aller Schritte (#90; nicht die Wanduhr, die
# misst der Runner am Container), null, sobald ein Schritt mit Ergebniszeile das Feld nicht kennt. cliComplete: false, sobald eine
# der beiden Summen null ist, ein Schritt keine Ergebniszeile hat oder unlesbare Zeilen übersprungen wurden (dann Untergrenze).
# Ein Abbruch wegen der Kostengrenze (#55) ist kein Fehler des Laufs: Er endet mit der Rückfrage.
# Argument „aufruf“ (Einzelaufruf): Fehlen Kosten, sind sie unbekannt (null) statt 0; der Bau zählt sie unverändert als 0
# (Runden sind seit #90 in beiden Fällen null, wenn sie fehlen). costComplete (#89): false, sobald ein Schritt keine Kosten geliefert hat (keine
# Ergebniszeile oder kein total_cost_usd) oder unlesbare Zeilen übersprungen wurden; total_cost_usd ist dann nur eine Untergrenze.
# Wanduhr der Schritte (#112): steps_wall_ms ist die Summe der wallMs aller Schritte, wait_ms die Summe je Schritt von
# max(0, wallMs − duration_ms), also die Wartezeit zwischen Runden (Hintergrund-Agenten oder -Befehle). steps listet je Schritt
# {step, wallMs, durationMs, rounds}, nur Schrittname und Zahlen, nie Inhalte. Fehlt ein Wert, ist das Feld null, nie 0.
write_total() {
  jsonl "$WORK_DIR/claude.jsonl" | jq -s -c --arg cut "$BUDGET_STOP" --arg call "${1:-}" 'def total(f): map(f) | if length == 0 or any(. == null) then null else add end;
    def models: if (.modelUsage | type) == "object" and (.modelUsage | length) > 0 then [.modelUsage[]] else null end;
    def tokens($k): models as $m | if $m != null and all($m[]; type == "object" and (.[$k] | type) == "number")
      then $m | map(.[$k]) | add else null end;
    def missing: if . == null then ["result"] elif models == null then ["modelUsage"]
      else ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"] as $f
        | [$f[] as $k | select(tokens($k) == null) | "modelUsage." + $k] end;
    [.[] | select(.type == "factory-step")] as $steps | [$steps[].reported] as $all
    | [$all[] | select(. != null) | if $cut != "" and .subtype == "error_max_budget_usd" then .is_error = false else . end]
    | {type: "result", subtype: "factory-total",
      is_error: (map(.is_error // false) | any),
      num_turns: total(.num_turns | numbers // null),
      duration_ms: total(.duration_ms | numbers // null),
      total_cost_usd: (if $call != "" then total(.total_cost_usd | numbers // null) else map(.total_cost_usd // 0) | add // 0 end),
      result: (last.result // ""),
      errors: [ .[] | select(.is_error == true) | .result, (if (.errors | type) == "array" then .errors[] else empty end) | strings ],
      usage: ($all | {input_tokens: total(tokens("inputTokens")), output_tokens: total(tokens("outputTokens")),
        cache_read_input_tokens: total(tokens("cacheReadInputTokens")), cache_creation_input_tokens: total(tokens("cacheCreationInputTokens"))}),
      modelUsage: (reduce (map(if (.modelUsage | type) == "object" then .modelUsage | keys_unsorted else [] end) | add // [])[] as $m ({}; .[$m] = {})),
      usageGaps: [$steps[] | {step, missing: ((.reported | missing) + (if (.unreadable // 0) > 0 then ["unreadableLines"] else [] end))}
        | select(.missing | length > 0)],
      costComplete: ($steps | all((.reported.total_cost_usd | type) == "number" and (.unreadable // 0) == 0)),
      cliComplete: ($steps | all((.reported.duration_ms | type) == "number" and (.reported.num_turns | type) == "number"
        and (.unreadable // 0) == 0))}
    + ([$steps[] | {step: (.step | strings // null), wallMs: (.wallMs | numbers // null),
        durationMs: (.reported.duration_ms | numbers // null), rounds: (.rounds | numbers // null)}] as $w
      | {steps_wall_ms: ($w | total(.wallMs)),
        wait_ms: ($w | total(if .wallMs == null or .durationMs == null then null else [.wallMs - .durationMs, 0] | max end)),
        steps: $w})' >> "$WORK_DIR/claude.jsonl" 2>/dev/null
}

# Hat der Agent schon einen Endstand gemeldet (Rückfrage, Fehlschlag …)? Dann keinen weiteren Schritt starten.
reported_end() {
  local st; st=$(jq -r '.status // empty' "$WORK_DIR/status.json" 2>/dev/null || true)
  case "$st" in question|failed|rejected|approved|accepting|review) return 0 ;; esac
  return 1
}

# Anweisungen eines Schritts mit den Werten dieses Laufs
step_text() { sed -e 's/\$FACTORY_DEFAULT_BRANCH/'"$DEFAULT_BRANCH"'/g' -e 's/\$ISSUE/'"$ISSUE"'/g' "/factory/workflows/$WORKFLOW/steps/$1.md"; }

: > "$WORK_DIR/claude.jsonl"; : > "$WORK_DIR/claude.err"
set +e
if [ "$WORKFLOW" = "pocock" ] && [ "$PHASE" = "build" ]; then
  # Matt Pococks Skills dürfen nur per /befehl gestartet werden: die Factory ruft sie nacheinander auf, jeder Schritt mit frischem Kontext.
  ISSUE_URL="https://github.com/$REPO/issues/$ISSUE"
  CODE=0
  if [ "$MODE" = "new" ] || [ "$MODE" = "retry" ]; then
    SUBS=$(gh issue view "$ISSUE" -R "$REPO" --json subIssues --jq '.subIssues.totalCount' 2>/dev/null || echo 0)
    if [ "${SUBS:-0}" = "0" ] && budget_before to-tickets; then
      log "Schritt 1: /to-tickets"
      factory-report architecture "Spec wird in Tickets zerlegt (/to-tickets)" >/dev/null
      run_step to-tickets "/to-tickets $ISSUE_URL

$(step_text to-tickets)

$(cat "$WORK_DIR/prompt.md")"; CODE=$?
      budget_cut to-tickets && CODE=0
    fi
    if [ $CODE -eq 0 ] && [ -z "$BUDGET_STOP" ] && ! reported_end && budget_before implement-spec; then
      log "Schritt 2: /implement-spec"
      factory-report implementing "Tickets werden umgesetzt (/implement-spec)" >/dev/null
      run_step implement-spec "/implement-spec $ISSUE_URL

$(step_text implement-spec)

$(cat "$WORK_DIR/prompt.md")"; CODE=$?
      budget_cut implement-spec && CODE=0
    fi
  elif budget_before implement; then
    log "Schritt 2: /implement ($MODE)"
    factory-report implementing "Befunde bzw. Änderungswunsch werden umgesetzt (/implement)" >/dev/null
    run_step implement "/implement $ISSUE_URL

$(step_text implement)

$(cat "$WORK_DIR/prompt.md")"; CODE=$?
    budget_cut implement && CODE=0
  fi
  if [ $CODE -eq 0 ] && [ -z "$BUDGET_STOP" ] && ! reported_end && budget_before finish; then
    log "Schritt 3: Abschluss"
    run_step finish "$(cat "$WORK_DIR/prompt.md")

$(step_text finish)"; CODE=$?
    budget_cut finish && CODE=0
  fi
  budget_question
  write_total
else
  log "Starte Claude Code ($MODEL, Phase: $PHASE, Workflow: $WORKFLOW) für $REPO#$ISSUE auf $BRANCH"
  CODE=0
  # Wie im Workflow pocock: Ist das Budget schon aufgebraucht, startet der Aufruf nicht (Rückfrage statt Lauf).
  if budget_before "$PHASE"; then
    # Ein Schritt „aufruf“ und dieselbe Gesamtzeile wie im Bau (#86): Tokens aus modelUsage, Lücken in usageGaps.
    run_step aufruf "$(cat "$WORK_DIR/prompt.md")"; CODE=$?
    # Abbruch wegen der Kostengrenze: kein Fehler (die Gesamtzeile setzt is_error zurück, Kosten und Verbrauch bleiben), dann Rückfrage
    budget_cut "$PHASE" && CODE=0
    # Ohne Ergebniszeile keine Gesamtzeile: Kosten bleiben unbekannt (null) statt 0
    if tail -n 1 "$WORK_DIR/claude.jsonl" | jq -R -e 'fromjson? | .reported != null' >/dev/null 2>&1; then write_total aufruf; fi
  fi
  budget_question
fi
set -e
log "Claude Code beendet mit Exit-Code $CODE"
# Kaskadenläufe veröffentlichen keine Anbietertexte über das Container-Log.
if [ "${FACTORY_ACCESS_CASCADE:-}" != 1 ]; then
  tail -n 1 "$WORK_DIR/claude.jsonl" | jq -R -r 'fromjson? | objects | "Ergebnis: " + ((.result // "-") | tostring | .[0:500])' 2>/dev/null || true
fi
exit $CODE
