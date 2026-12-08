#!/usr/bin/env bun
// Auf dem Runner-Host ausführen (gleiche FACTORY_CONFIG und Rechte wie der Runner).
import { accessCascade, accessMarks, exhaustionText, markAccess } from "../runner/access.ts";
import { loadConfig } from "../runner/main.ts";

try {
  const [command, id, option, ...rest] = process.argv.slice(2);
  const list = command === "list" && id === undefined;
  if (!list && !(command === "mark" && id && (option === undefined || option === "--clear") && !rest.length)) {
    throw new Error("Aufruf: factory-access.ts list | mark <id> [--clear]");
  }
  const cfg = loadConfig();
  const cascade = accessCascade(cfg);
  if (!cascade) throw new Error("Keine Zugangs-Kaskade konfiguriert (access.cascade).");
  if (list) {
    const marks = accessMarks(cfg);
    for (const { id, provider } of cascade) {
      const mark = marks.get(id);
      console.log(`${id}\t${provider}\t${mark ? `${exhaustionText(mark.reason)} seit ${new Date(mark.markedAt).toISOString()}` : "verfügbar"}` +
        (mark?.resetAt !== undefined ? ` bis ${new Date(mark.resetAt).toISOString()}` : ""));
    }
  } else {
    markAccess(cfg, id, option === "--clear" ? null : "budget");
    console.log(option === "--clear" ? `Marke für ${id} gelöscht.` : `${id} als erschöpft markiert.`);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
