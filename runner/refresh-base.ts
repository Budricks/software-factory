// Nur vollständige Kandidaten aus einem vom Runner erzeugten Git-Bundle gelangen in die Prüfung.
// Das Job-Image erhält weder den Arbeitsordner des alten Jobs noch GitHub-/Modellzugänge.
export const verifyCandidate = `set -eu
export FACTORY_WORK="$(mktemp -d)"
cd "$FACTORY_WORK"
git clone --quiet --branch candidate /candidate.bundle repo
cd repo
test "$(git rev-parse HEAD)" = "$1"
node --input-type=module -e 'import { verifyVorgaben } from "/factory/setup-config.mjs"; console.log(JSON.stringify([...verifyVorgaben(process.cwd())]))'
setup=$(node /factory/setup-config.mjs --verify)
install=$(printf '%s' "$setup" | sed '1{/^ALT$/d;}' | jq -er '.install // ""')
if [ -n "$install" ]; then bash -lc "$install" >/dev/null 2>&1; fi
factory-verify "$PWD" >/dev/null 2>&1
test "$(git rev-parse HEAD)" = "$1"
cat "$FACTORY_WORK/verify.json"`;
