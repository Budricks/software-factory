#!/bin/bash
# Mac Studio, isoliertes Test-Image mit den Werkzeugen dieses Zweigs.
# Aufruf im Factory-Checkout: bash scripts/hv-offline-probe.sh IMAGE HV-TESTCHECKOUT
set -euo pipefail
image=${1:?Test-Image fehlt}
checkout=${2:?frischer HV-Testcheckout fehlt}
[[ -d "$checkout/.git" && ! -e "$checkout/.env" && ! -e "$checkout/node_modules" ]]
deadline=$(node -p 'new Date(Date.now()+600000).toISOString()')
id=$(docker run --rm -d --tmpfs /tmp:rw,nosuid,nodev,mode=1777 -e REPO=Budricks/hausverwaltung \
  -e FACTORY_DEADLINE="$deadline" --entrypoint sleep "$image" 650)
trap 'docker stop -t 1 "$id" >/dev/null' EXIT
COPYFILE_DISABLE=1 tar -C "$checkout" -cf - . | docker exec -i "$id" bash -c 'mkdir ~/hv && cd ~/hv && tar -xf - 2>/dev/null'
docker exec -i "$id" bash -c 'cat > ~/probe.mjs' < scripts/hv-netzprobe.mjs
docker run --rm --network none -i --entrypoint node "$image" --input-type=module < scripts/hv-netzprobe.mjs
bun -e 'import {offlineArgs,serveHvTests} from "./runner/hv-offline.ts";
  const [id, deadline, image] = process.argv.slice(-3);
  await serveHvTests(id, 1001, offlineArgs(image,1001,[],deadline), Date.parse(deadline))' "$id" "$deadline" "$image" &
docker exec -i "$id" bash -se <<'JOB'
cd ~/hv
set -o pipefail
test -z "$(git status --porcelain)"
mkdir ~/job
export FACTORY_WORK="$HOME/job"
for i in {1..50}; do [[ ! -f /tmp/hv-service ]] || break; sleep 0.1; done
printf '## Issue: Test\ntest:skonto-altplan test:t2-sepa-vorabankuendigung-abschnitte\n## Verlauf\n' > ~/job/prompt.md
factory-hv-db-test --auftrag | jq -e '.tests | select(length == 2 and any(.[]; .name == "test:t2-sepa-vorabankuendigung-abschnitte" and .exit == 0))'
cp ~/probe.mjs scripts/test-t2-netzprobe.ts
npm pkg set 'scripts.test:t2-netzprobe=tsx scripts/test-t2-netzprobe.ts'
factory-hv-db-test test:t2-netzprobe | jq -e '.tests[0] | select(.exit == 0 and .output == "PASS")'
# Auch die reguläre Prüfung muss den Netzwerkfehler im Projektcode sehen.
jq '.checks = {test:"bash .factory/wegwerf-db.sh >/dev/null && node --import tsx scripts/test-t2-netzprobe.ts"}' .factory/setup.json > .factory/probe.json
mv .factory/probe.json .factory/setup.json
git add .factory/setup.json package.json scripts/test-t2-netzprobe.ts
git -c user.name=Probe -c user.email=probe@example.invalid commit -qm "Nur im Prüfcontainer"
export FACTORY_BASE_BRANCH=factory/1
FACTORY_BASE_SHA=$(git rev-parse HEAD^)
export FACTORY_BASE_SHA
factory-verify "$PWD"
grep -qF "$FACTORY_BASE_SHA" "$FACTORY_WORK/verify.md"
jq -e '.ok and (.results[0].tail | contains("PASS externe Adresse unerreichbar"))' "$FACTORY_WORK/verify.json"
JOB
