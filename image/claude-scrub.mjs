// Startet Claude für einen Kaskadenzugang. Keine ungeschwärzte Ausgabe in die Job-Dateien schreiben.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";

const access = process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY;
if (!access) {
  console.error("Claude-Kaskadenzugang fehlt.");
  process.exit(1);
}
const replacement = "[Zugangsdaten entfernt]";
const escaped = JSON.stringify(access).slice(1, -1);
const scrub = (text) => {
  if (escaped !== access) text = text.replaceAll(escaped, replacement);
  return text.replaceAll(access, replacement);
};

function scrubJsonl(line) {
  let event;
  try { event = JSON.parse(line); } catch { return scrub(line); }
  // Zuerst dekodieren: Der Zugang kann in JSON z. B. mit maskierten Anführungszeichen stehen.
  return JSON.stringify(event, (_key, value) => typeof value === "string" ? scrub(value) : value);
}

// Der Entrypoint liefert auf fd 0 nur den Auftrag; Ausgaben bleiben zur Schwärzung im Wrapper.
const child = spawn("claude", process.argv.slice(2), { stdio: [0, "pipe", "pipe"] });
const copy = (source, dest, transform) => pipeline(async function* () {
  for await (const line of createInterface({ input: source, crlfDelay: Infinity })) yield transform(line) + "\n";
}, dest, { end: false });
try {
  const [[code]] = await Promise.all([
    once(child, "close"), copy(child.stdout, process.stdout, scrubJsonl), copy(child.stderr, process.stderr, scrub),
  ]);
  process.exitCode = code ?? 1;
} catch {
  child.kill();
  console.error("Claude konnte nicht gestartet oder seine Ausgabe nicht verarbeitet werden.");
  process.exitCode = 1;
}
