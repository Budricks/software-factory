#!/usr/bin/env bash
# Manueller Studio-Betrieb; kein Einstiegspunkt des Runners.
set +x
set -euo pipefail
umask 077

sha=174f27ddf9eb3c27a714dac4a3f5b1e5e4197a19
prefix=sf-studio-pr156
label=com.budricks.studio-pr156
image="$prefix:$sha"
local_port=4156
https_port=8443
ttl=7200
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

fail() { echo "$*" >&2; exit 1; }
d() { docker --context colima-factory "$@"; }

work= net= app= proxy= serve_pid=
cleanup() {
  local rc=$? failed=0
  trap - EXIT
  trap '' INT TERM HUP
  if [[ -n "$serve_pid" ]]; then
    kill -TERM "$serve_pid" 2>/dev/null || true
    wait "$serve_pid" 2>/dev/null || true
  fi
  if [[ -n "$proxy" ]]; then d rm -f "$proxy" >/dev/null || failed=1; fi
  if [[ -n "$app" ]]; then d rm -f "$app" >/dev/null || failed=1; fi
  if [[ -n "$net" ]]; then d network rm "$net" >/dev/null || failed=1; fi
  if [[ -n "$work" ]]; then rm -rf -- "$work" || failed=1; fi
  if (( failed )); then echo 'Rückbau unvollständig; Notrückbau (down) siehe Runbook.' >&2; exit 1; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# Notrückbau nur für eindeutig gekennzeichnete Objekte; nie nach Präfix löschen.
remove_owned() {
  local kind=$1 name=$2 format=$3 info id owner
  info=$(d "$kind" inspect --format "{{.Id}} {{index $format \"$label\"}}" "$name" 2>/dev/null) || {
    # Fehler des Daemons nicht mit "Objekt fehlt" verwechseln.
    if [[ "$kind" == container ]]; then
      info=$(d container ls -a --format '{{.Names}}') || return 1
    else
      info=$(d network ls --format '{{.Name}}') || return 1
    fi
    ! grep -Fxq "$name" <<< "$info"
    return
  }
  read -r id owner <<< "$info"
  [[ "$owner" == "$sha" ]] || { echo "Fremdes Objekt bleibt unverändert: $name" >&2; return 1; }
  if [[ "$kind" == container ]]; then d rm -f "$id"; else d network rm "$id"; fi
}

case "${1:-}" in
  build)
    [[ $# == 2 ]] || fail 'Aufruf: studio-pr156.sh build <lokales App-Git-Repo>'
    [[ $(git -C "$2" rev-parse --verify "$sha^{commit}") == "$sha" ]] || fail 'Sollcommit fehlt.'
    work=$(mktemp -d)
    git -C "$2" archive "$sha" | tar -xf - -C "$work"
    d build --label "$label=$sha" -t "$image" -f "$here/studio-pr156.Dockerfile" "$work"
    ;;
  serve)
    [[ $# == 1 ]] || fail 'Aufruf: studio-pr156.sh serve'
    engine=$(d version --format '{{.Server.Version}}')
    [[ "$engine" =~ ^([1-9][0-9]*)\. ]] && (( BASH_REMATCH[1] >= 28 )) || fail 'Docker Engine ab 28 für Loopback-Isolation erforderlich.'
    [[ $(d image inspect --format "{{index .Config.Labels \"$label\"}}" "$image") == "$sha" ]] || fail 'Zuerst das Soll-Image bauen.'
    tailscale serve status --json | jq -es --arg p "$https_port" '
      length == 1 and (.[0] | (type == "object" or . == null) and (any(.. | objects;
        ((.TCP // {}) | has($p)) or
        ([((.Web // {}), (.AllowFunnel // {})) | keys[] | endswith(":" + $p)] | any)
      ) | not))' >/dev/null || fail "Serve-Port $https_port ist belegt oder nicht prüfbar."
    host=$(tailscale status --json | jq -er '.Self.DNSName | rtrimstr(".") | select(test("^[a-z0-9.-]+[.]ts[.]net$"))')
    work=$(mktemp -d)
    # Neues Preview-Passwort: interaktiv und ohne Echo. Kein bestehender Zugang wird übernommen.
    htpasswd -nB -C 12 preview > "$work/auth"
    IFS= read -r auth < "$work/auth"
    [[ "$auth" =~ ^preview:\$2[aby]\$12\$[A-Za-z0-9./]{53}$ ]] || fail 'Kein gültiger bcrypt-Eintrag.'
    cat > "$work/Caddyfile" <<EOF
{
    admin off
}
:8080 {
    basic_auth bcrypt "PR156 Studio Demo" {
        preview ${auth#preview:}
    }
    reverse_proxy $prefix-app:3000 {
        header_up -Authorization
        header_up X-Forwarded-Proto https
    }
}
EOF
    unset auth
    net=$(d network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated --label "$label=$sha" "$prefix-net")
    # Docker-Timer sind ein zusätzlicher Schutz, falls die macOS-Sitzung unerwartet endet.
    app=$(d create --name "$prefix-app" --label "$label=$sha" --network "$net" --init \
      --cap-drop ALL --security-opt no-new-privileges --memory 4g --pids-limit 1024 \
      --entrypoint /usr/bin/timeout "$image" -s KILL "$ttl" npm run start:demo -- -p 3000 -H 0.0.0.0)
    proxy=$(d create --name "$prefix-proxy" --label "$label=$sha" --network bridge --init \
      --cap-drop ALL --security-opt no-new-privileges --publish "127.0.0.1:$local_port:8080" \
      --entrypoint /bin/busybox caddy:2-alpine timeout -s KILL "$ttl" caddy run --config /etc/caddy/Caddyfile --adapter caddyfile)
    d cp "$work/Caddyfile" "$proxy:/etc/caddy/Caddyfile"
    rm -rf -- "$work"
    work=
    deadline=$((SECONDS + ttl))
    d start "$app" "$proxy" >/dev/null
    d network connect "$net" "$proxy"

    # Der Linux-Gast ist nicht der Mac: auf macOS den Colima-Forward und die Auth-Challenge prüfen.
    ready=false
    for ((i=0; i<30; i++)); do
      if curl -q --noproxy '*' --max-time 2 -sS -D - -o /dev/null "http://127.0.0.1:$local_port/" 2>/dev/null |
        awk '/^HTTP\// && $2 == 401 { status=1 } tolower($0) ~ /^www-authenticate: basic realm="pr156 studio demo"/ { auth=1 } END { exit !(status && auth) }'; then
        ready=true
        break
      fi
      sleep 1
    done
    "$ready" || fail 'Auf macOS kommt die dedizierte 401-Challenge nicht an; keine Freigabe.'
    lsof -nP -a -iTCP:"$local_port" -sTCP:LISTEN -Fn | awk -v port="$local_port" '
      /^n/ {
        if ($0 == "n127.0.0.1:" port || $0 == "n[::1]:" port) local=1
        else foreign=1
      }
      END { exit !(local && !foreign) }' || fail 'Der macOS-Listener ist nicht eindeutig auf Loopback beschränkt.'

    # Im Vordergrundmodus von Serve (kein --bg/Funnel): die Route gehört dieser CLI-Sitzung.
    tailscale serve --https="$https_port" "http://127.0.0.1:$local_port" &
    serve_pid=$!
    echo "Vorschau-Kandidat: https://$host:$https_port/ (maximal zwei Stunden; erst nach HTTP-Abnahme teilen)"
    while kill -0 "$serve_pid" 2>/dev/null && (( SECONDS < deadline )); do
      sleep 1
    done
    if (( SECONDS < deadline )); then
      status=0
      wait "$serve_pid" || status=$?
      serve_pid=
      exit "$status"
    fi
    ;;
  down)
    [[ $# == 1 ]] || fail 'Aufruf: studio-pr156.sh down'
    result=0
    remove_owned container "$prefix-proxy" .Config.Labels || result=1
    remove_owned container "$prefix-app" .Config.Labels || result=1
    remove_owned network "$prefix-net" .Labels || result=1
    exit "$result"
    ;;
  *) fail 'Aufruf: studio-pr156.sh {build <App-Repo>|serve|down}';;
esac
