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
if [ "$PROVIDER" = openai ] && [ -z "${FACTORY_STAGE:-}" ]; then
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
  "${DROP[@]}" env FACTORY_STAGE=prepare bash "$0" 2>/dev/null; CODE=$?
  set -e
  if [ "$CODE" -ne 0 ]; then
    PREP_ERROR="Vorbereitung des Repos fehlgeschlagen (Exit-Code $CODE)."
    log "$PREP_ERROR" >&2  # Rückfall, falls die Rechteabgabe/der Schreibzugriff auf /work selbst scheitert
    append_err openai.err "$PREP_ERROR"
    exit "$CODE"
  fi

  # Anweisungen für den Arbeiter (#11): keine Slash-Commands/Skills/Sub-Agents, sondern ausdrückliche Schritte je Phase
  # (image/openai/). Auftrag = prompt.md + Phasenanweisung; Instruktionen = Playbook + OpenAI-Zusatz.
  # Bau im Workflow pocock: ein Lauf mit ausdrücklicher Schrittfolge (statt mehrerer Claude-Aufrufe).
  export PHASE="${PHASE:-build}"
  FACTORY_DEFAULT_BRANCH=$(head -n 1 "$WORK_DIR/default-branch" 2>/dev/null | tr -cd 'a-zA-Z0-9._/-')
  [ -n "$FACTORY_DEFAULT_BRANCH" ] || { append_err openai.err "Standard-Branch des Repos unbekannt. Der Lauf wird abgebrochen."; exit 1; }
  export FACTORY_DEFAULT_BRANCH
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
    --pass-env PLAYWRIGHT_BROWSERS_PATH --pass-env FACTORY_DEFAULT_BRANCH --key-stdin \
    2> >("${DROP[@]}" tee -a "$WORK_DIR/openai.err" >&2)
  CODE=${PIPESTATUS[1]}
  set -e
  OPENAI_KEY=""
  log "OpenAI-Arbeiter beendet mit Exit-Code $CODE"
  exit $CODE
fi

# Nur feste Schrittnamen und Fehlerklassen sichern. Der Runner übernimmt openai.err in den Laufbeleg.
prepare_failure() {
  local rc="$1" stderr="${2:-}" kind=unclassified utc
  # Bei nicht umhüllten Shell-Schritten ist stderr unbekannt, nicht nachweislich leer.
  if [ $# -eq 2 ] && [ -z "$stderr" ]; then kind=no-stderr; fi
  case "$stderr" in
    *"No space left on device"*|*"Read-only file system"*) kind=filesystem ;;
    *"dubious ownership"*|*"Permission denied"*|*"Operation not permitted"*) kind=permissions ;;
    *"Authentication failed"*|*"Bad credentials"*|*"HTTP 401"*|*"HTTP 403"*) kind=auth ;;
    *"Could not resolve host"*|*"Could not resolve proxy"*) kind=dns ;;
    *"Failed to connect"*|*"Connection timed out"*|*"Connection reset"*|*"SSL certificate problem"*) kind=connection ;;
    *"couldn't find remote ref"*|*"is not a commit"*|*"unknown revision"*) kind=git-ref ;;
  esac
  if [ "$PREP_STEP" = git-ls-remote ] && [ "$rc" = 2 ]; then kind=git-ref; fi
  utc=$(date -u +%Y-%m-%dT%H:%M:%SZ) || utc=unbekannt
  append_err openai.err "Vorbereitungsschritt: $PREP_STEP (Exit-Code $rc). UTC: $utc; Fehlerklasse: $kind."
}

# stdout unverändert durchreichen (u.a. für gh/JQ-Abfragen). Nur die ersten 8 KiB stderr
# des fehlgeschlagenen Befehls klassifizieren; den Rest ablesen, damit sich dessen Exitcode nicht ändert.
prepare_command() {
  if [ "$PROVIDER" != openai ]; then "$@"; return; fi
  local stderr rc
  if { stderr=$("$@" 2>&1 1>&4 4>&- | { head -c 8192 | tr -d '\000'; cat >/dev/null; }; exit "${PIPESTATUS[0]}"); } 4>&1; then
    return 0
  else
    rc=$?
  fi
  prepare_failure "$rc" "$stderr"
  return "$rc"
}

if [ "$PROVIDER" = openai ]; then
  trap 'rc=$?; prepare_failure "$rc"; exit "$rc"' ERR
fi
PREP_STEP=workflow
MODEL="${MODEL:-opus}"
export PHASE="${PHASE:-build}"   # check = prüfen, build = entwickeln, accept = unabhängige Abnahme
WORKFLOW="${WORKFLOW:-starter-kit}"

# Workflow-Skills als Nutzer-Skills bereitstellen (landen nicht im Ziel-Repo)
prepare_command mkdir -p "$HOME/.claude/skills" || exit $?
if [ -d "/factory/workflows/$WORKFLOW/skills" ]; then
  prepare_command cp -r "/factory/workflows/$WORKFLOW/skills/." "$HOME/.claude/skills/" || exit $?
fi

PREP_STEP=gh-auth
prepare_command gh auth setup-git >/dev/null || exit $?
GH_LOGIN=$(prepare_command gh api user --jq .login) || exit $?
GH_ID=$(prepare_command gh api user --jq .id) || exit $?
PREP_STEP=git-config
prepare_command git config --global user.name "$GH_LOGIN (Software Factory)" || exit $?
prepare_command git config --global user.email "${GH_ID}+${GH_LOGIN}@users.noreply.github.com" || exit $?
prepare_command git config --global init.defaultBranch main || exit $?

PREP_STEP=work-dir
cd "$WORK_DIR"
if [ ! -d repo/.git ]; then
  PREP_STEP=clone
  log "Klone $REPO"
  prepare_command gh repo clone "$REPO" repo -- --quiet || exit $?
fi
PREP_STEP=repo-dir
cd repo
PREP_STEP=git-fetch
prepare_command git fetch --quiet origin || exit $?
PREP_STEP=gh-default-branch
DEFAULT_BRANCH=$(prepare_command gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name) || exit $?
PREP_STEP=git-ls-remote
LS_ARGS=(--heads origin "refs/heads/$BRANCH")
# Nur außerhalb der Abnahme ist ein noch nicht angelegter Arbeitsbranch normal.
if [ "$PHASE" = accept ]; then LS_ARGS=(--exit-code "${LS_ARGS[@]}"); fi
REMOTE_REF=$(prepare_command git ls-remote "${LS_ARGS[@]}") || exit $?

require_pr_head() {
  if [[ ! "${FACTORY_PR_HEAD:-}" =~ ^[0-9a-f]{40}$ ]] || [ "$1" != "$FACTORY_PR_HEAD" ]; then
    if [ "$PROVIDER" = openai ]; then prepare_failure 1 "unknown revision"; fi
    log "Der erwartete PR-Head fehlt oder stimmt nicht mit dem Branch überein." >&2
    exit 1
  fi
}
if [ "$PHASE" = accept ]; then
  PREP_STEP=git-pr-head
  require_pr_head "${REMOTE_REF%%$'\t'*}"
  FETCHED_HEAD=$(prepare_command git rev-parse --verify "refs/remotes/origin/$BRANCH") || exit $?
  require_pr_head "$FETCHED_HEAD"
fi
PREP_STEP=git-checkout
if [ -n "$REMOTE_REF" ]; then
  prepare_command git checkout --quiet -B "$BRANCH" "refs/remotes/origin/$BRANCH" || exit $?
  if [ "$PHASE" = accept ]; then
    PREP_STEP=git-reset
    prepare_command git reset --quiet --hard "$FACTORY_PR_HEAD" || exit $?
    PREP_STEP=git-clean
    prepare_command git clean -ffdxq || exit $?
  fi
else
  prepare_command git checkout --quiet -B "$BRANCH" "origin/$DEFAULT_BRANCH" || exit $?
fi

# Abhängigkeiten installieren (zum Entwickeln und für die Abnahme nötig)
if [ "$PHASE" != "check" ] && [ -f .factory/setup.json ]; then
  PREP_STEP=setup-config
  INSTALL=$(prepare_command jq -r '.install // empty' .factory/setup.json) || exit $?
  if [ -n "$INSTALL" ]; then
    log "Setup: $INSTALL"
    bash -lc "$INSTALL" > "$WORK_DIR/setup.log" 2>&1 || log "Setup fehlgeschlagen (siehe $WORK_DIR/setup.log), der Agent kümmert sich"
  fi
fi

if [ "$PHASE" = accept ]; then
  PREP_STEP=git-pr-head
  CHECKED_OUT_HEAD=$(prepare_command git rev-parse --verify HEAD) || exit $?
  require_pr_head "$CHECKED_OUT_HEAD"
fi

export FACTORY_DEFAULT_BRANCH="$DEFAULT_BRANCH"
# OpenAI-Vorbereitung (als pwuser) endet hier; den Arbeiter startet Stufe 2 oben (sie braucht den Standard-Branch)
PREP_STEP=default-branch-datei
if [ "$PROVIDER" = openai ]; then printf '%s\n' "$DEFAULT_BRANCH" > "$WORK_DIR/default-branch"; exit 0; fi
MODE="${MODE:-new}"

# Playbook: eigenes pro Workflow, sonst das allgemeine
PLAYBOOK="/factory/workflows/$WORKFLOW/playbook.md"
[ -f "$PLAYBOOK" ] || PLAYBOOK=/factory/playbook.md

# Ein Claude-Code-Aufruf. Alle Aufrufe eines Laufs landen hintereinander in $WORK_DIR/claude.jsonl.
run_claude() {
  claude -p "$1" \
    --append-system-prompt-file "$PLAYBOOK" \
    --add-dir "/factory/workflows" \
    --model "$MODEL" \
    --dangerously-skip-permissions \
    --output-format stream-json --verbose \
    >> "$WORK_DIR/claude.jsonl" 2>> "$WORK_DIR/claude.err" < /dev/null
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
    if [ "${SUBS:-0}" = "0" ]; then
      log "Schritt 1: /to-tickets"
      factory-report architecture "Spec wird in Tickets zerlegt (/to-tickets)" >/dev/null
      run_claude "/to-tickets $ISSUE_URL

$(step_text to-tickets)

$(cat "$WORK_DIR/prompt.md")"; CODE=$?
    fi
    if [ $CODE -eq 0 ] && ! reported_end; then
      log "Schritt 2: /implement-spec"
      factory-report implementing "Tickets werden umgesetzt (/implement-spec)" >/dev/null
      run_claude "/implement-spec $ISSUE_URL

$(step_text implement-spec)

$(cat "$WORK_DIR/prompt.md")"; CODE=$?
    fi
  else
    log "Schritt 2: /implement ($MODE)"
    factory-report implementing "Befunde bzw. Änderungswunsch werden umgesetzt (/implement)" >/dev/null
    run_claude "/implement $ISSUE_URL

$(step_text implement)

$(cat "$WORK_DIR/prompt.md")"; CODE=$?
  fi
  if [ $CODE -eq 0 ] && ! reported_end; then
    log "Schritt 3: Abschluss"
    run_claude "$(cat "$WORK_DIR/prompt.md")

$(step_text finish)"; CODE=$?
  fi
  # Eine Gesamtzeile für den Runner: Kosten, Schritte und Dauer aller Aufrufe zusammen.
  # Tokens (usage) nur, wenn jeder Aufruf sie meldet, sonst null (unbekannt, nie 0); modelUsage: gemeldete Modelle.
  jq -s -c 'def total(f): map(f) | if length == 0 or any(. == null) then null else add end;
    [.[] | select(.type == "result")] | {type: "result", subtype: "factory-total",
      is_error: (map(.is_error // false) | any), num_turns: (map(.num_turns // 0) | add // 0),
      duration_ms: (map(.duration_ms // 0) | add // 0), total_cost_usd: (map(.total_cost_usd // 0) | add // 0),
      result: (last.result // ""),
      usage: {input_tokens: total(.usage.input_tokens), output_tokens: total(.usage.output_tokens),
        cache_read_input_tokens: total(.usage.cache_read_input_tokens), cache_creation_input_tokens: total(.usage.cache_creation_input_tokens)},
      modelUsage: (reduce (map(.modelUsage // {} | keys_unsorted) | add // [])[] as $m ({}; .[$m] = {}))}' "$WORK_DIR/claude.jsonl" >> "$WORK_DIR/claude.jsonl" 2>/dev/null
else
  log "Starte Claude Code ($MODEL, Phase: $PHASE, Workflow: $WORKFLOW) für $REPO#$ISSUE auf $BRANCH"
  run_claude "$(cat "$WORK_DIR/prompt.md")"; CODE=$?
fi
set -e
log "Claude Code beendet mit Exit-Code $CODE"
tail -n 1 "$WORK_DIR/claude.jsonl" | jq -r '"Ergebnis: " + ((.result // "-") | tostring | .[0:500])' 2>/dev/null || true
exit $CODE
