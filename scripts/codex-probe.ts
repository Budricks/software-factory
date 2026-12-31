// Probe der Codex-Sperren vor dem Einschalten der Prüfstation, als root auf dem Runner-Host. Anleitung: docs/codex-pruefstation.md
// Nutzt den Weg des Runners aus runner/codex-isolation.ts, aber nur mit selbst angelegten Testdateien: kein Modell, kein GitHub, keine Zugangsdatei.
import { probeCodexIsolation } from "../runner/codex-isolation.ts";
import { loadConfig } from "../runner/main.ts";

const abort = new AbortController();
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => abort.abort()); // erst aufräumen, dann enden
try {
  if (process.argv.length > 2) throw new Error("Aufruf ohne Argumente: codex-probe.ts (liest codexStation aus FACTORY_CONFIG)");
  if (process.getuid?.() !== 0) throw new Error("Bitte als root ausführen, sonst wird der Kontowechsel nicht geprüft.");
  const { account = "", codexBin = "", workRoot = "" } = loadConfig().codexStation ?? {}; // `enabled` darf noch false sein
  await probeCodexIsolation({ account, codexBin, workRoot }, (what) => console.log(`OK      ${what}`), abort.signal);
  console.log("\nPROBE BESTANDEN");
} catch (e) {
  console.error(`FEHLER  ${(e as Error).message}\n\nPROBE NICHT BESTANDEN: Station ausgeschaltet lassen.`);
  process.exitCode = 1;
}
