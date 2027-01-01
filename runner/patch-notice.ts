import type { PatchFinding } from "./patch-filter.ts";
import { protocolLocations, redactProtocol, TOKEN_PATTERNS } from "./protocol.ts";

type Finding = PatchFinding & { attempt: number };
const hidden = "[Datei ausgeblendet]";
const rules = new Set(["KNOWN_SECRET", "PROTOCOL_ASSIGNMENT", "URL_PASSWORD", "KEYED_VALUE", "BEARER", "TOKEN",
  ...Object.keys(TOKEN_PATTERNS).map(name => "TOKEN_PATTERNS." + name)]);

// Ausschließlich für die Ausgabe. Ein Pfad im Diff kann auch Fragmente einer
// beanstandeten Zeile spiegeln. Keine Rohzeile verlässt diesen Vergleich.
export function pathProtection() {
  const fragments = new Set<string>();
  const checks: ReturnType<typeof protocolLocations>["repeated"][] = [];
  let overflow = false;
  function observe(patch: string, secrets: string[]) {
    const locations = protocolLocations(patch, secrets, 50);
    checks.push(locations.repeated);
    if (locations.overflow || locations.matches.length === 50 ||
        locations.matches.some(m => m.pattern === "TOKEN_PATTERNS.pem")) overflow = true;
    const seen = new Set<number>();
    for (const { index } of locations.matches) {
      if (overflow) break;
      const start = patch.lastIndexOf("\n", index) + 1;
      if (seen.has(start)) continue;
      seen.add(start);
      const lf = patch.indexOf("\n", index);
      const end = lf < 0 ? patch.length : lf;
      // Schlüssel wie „password“ selbst sind kein Fund. Nur hinter dem
      // unveränderten Zeilenanfang vergleichen, bei großen Zeilen Namen ausblenden.
      if (end - start > 32_000) { overflow = true; break; }
      const clean = redactProtocol(patch.slice(start, end), secrets);
      let i = start;
      while (i < end && patch[i] === clean[i - start]) i++;
      for (; i + 6 <= end; i++) {
        fragments.add(patch.slice(i, i + 6).toLowerCase());
        if (fragments.size >= 32_000) { overflow = true; break; }
      }
    }
  }
  const reflects = (s: string) => {
    if (checks.some(repeated => repeated(s))) return true;
    for (let i = 0; i + 6 <= s.length; i++) if (fragments.has(s.slice(i, i + 6).toLowerCase())) return true;
    return false;
  };
  function safe(file: string) {
    if (overflow || reflects(file)) return false;
    for (const [chunk] of file.matchAll(/[\w+/-]{2,}/g)) {
      // Auch mit vorangestelltem Verzeichnis oder Präfix alle Ausrichtungen prüfen.
      for (let offset = 0; offset < 4; offset++) {
        if (reflects(Buffer.from(chunk.slice(offset), "base64").toString())) return false;
      }
    }
    for (const [hex] of file.matchAll(/[a-f0-9]{2,}/gi)) {
      if (reflects(Buffer.from(hex, "hex").toString()) || reflects(Buffer.from(hex.slice(1), "hex").toString())) return false;
    }
    return true;
  }
  return { observe, safe };
}

// Nur die benannten Felder der hostseitigen Fundstellen übernehmen, nie Jobdaten.
export function findingsForReport(input: Finding[], safe?: (file: string) => boolean): Finding[] {
  if (!Array.isArray(input) || !input.length || input.length > 100) throw Error("Ungültiger Patchbefund");
  return input.map(({ file, line, pattern, attempt, side }) => {
    if (!rules.has(pattern) || !Number.isSafeInteger(line) || line < 0 || ![1, 2].includes(attempt) ||
        (side !== undefined && side !== "old" && side !== "patch")) throw Error("Ungültige Fundstelle");
    if (typeof file !== "string" || !file || file.length > 300 || /[\p{C}\p{Zl}\p{Zp}\\`<>%]/u.test(file) ||
        file.split("/").some(p => !p || p === "." || p === "..") || (safe && !safe(file))) file = hidden;
    return { attempt, file, line, pattern, ...(side ? { side } : {}) };
  });
}

export function patchNotice(findings: Finding[]) {
  return ["### Patchfilter – Fundstellen", "", ...findings.map(h => {
    const label = h.side === "old" ? "alte Zeile" : h.side === "patch" ? "Patchzeile" : "Zeile";
    return `    Versuch ${h.attempt} · ${h.file} · ${label} ${h.line} · ${h.pattern}`;
  })].join("\n");
}
