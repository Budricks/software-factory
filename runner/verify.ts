// Eingabegrenze für den vom Job geschriebenen Pflichtcheck-Nachweis.
const objekt = (wert: unknown): wert is Record<string, unknown> =>
  wert !== null && typeof wert === "object" && !Array.isArray(wert);
const nichtLeer = (wert: unknown): wert is string => typeof wert === "string" && wert.trim().length > 0;

export function istCommitSha(wert: unknown): wert is string {
  return typeof wert === "string" && (wert.length === 40 || wert.length === 64) && !/[^0-9a-f]/.test(wert);
}

/** Gibt nur für einen vollständigen, widerspruchsfreien grünen Nachweis die SHA zurück. */
export function grueneVerifySha(lesen: () => string | null): string | null {
  let nachweis: unknown;
  try {
    const roh = lesen();
    if (typeof roh !== "string") return null;
    nachweis = JSON.parse(roh);
  } catch { return null; } // Auch Lese-, Stat- und Schließfehler bleiben auf diese Quelle begrenzt.
  if (!objekt(nachweis) || !istCommitSha(nachweis.sha) || nachweis.ok !== true ||
      !Array.isArray(nachweis.results) || nachweis.results.length === 0) return null;
  const namen = new Set<string>();
  for (const ergebnis of nachweis.results) {
    if (!objekt(ergebnis) || !nichtLeer(ergebnis.name) || !nichtLeer(ergebnis.cmd) ||
        ergebnis.exit !== 0 || typeof ergebnis.tail !== "string" || namen.has(ergebnis.name)) return null;
    namen.add(ergebnis.name);
  }
  return nachweis.sha;
}
