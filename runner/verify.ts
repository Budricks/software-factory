// Eingabegrenze für den vom Job geschriebenen Pflichtcheck-Nachweis.
const objekt = (wert: unknown): wert is Record<string, unknown> =>
  wert !== null && typeof wert === "object" && !Array.isArray(wert);
const nichtLeer = (wert: unknown): wert is string => typeof wert === "string" && wert.trim().length > 0;

type GruenerNachweis = { sha: string; checks: ReadonlyMap<string, string> };

export function istCommitSha(wert: unknown): wert is string {
  return typeof wert === "string" && (wert.length === 40 || wert.length === 64) && !/[^0-9a-f]/.test(wert);
}

// Auf syntaktisch gültigem JSON: Schlüssel sind die Strings direkt vor einem
// Doppelpunkt. Vergleich nach Dekodierung und pro Objekt, auch in Metadaten.
function eindeutigeSchluessel(roh: string): boolean {
  const ebene: (Set<string> | null)[] = [];
  const struktur = /["{}\[\]]/g;
  const stringToken = /["\\]/g;
  const doppelpunkt = /[ \t\r\n]*:/y;
  for (let token; (token = struktur.exec(roh)) !== null;) {
    switch (token[0]) {
      case "{": ebene.push(new Set()); break;
      case "[": ebene.push(null); break;
      case "}": case "]": ebene.pop(); break;
      case '"': {
        stringToken.lastIndex = struktur.lastIndex;
        let ende;
        while ((ende = stringToken.exec(roh))?.[0] === "\\") stringToken.lastIndex++;
        if (!ende) return false;
        struktur.lastIndex = doppelpunkt.lastIndex = stringToken.lastIndex;
        if (!doppelpunkt.test(roh)) break;
        const namen = ebene.at(-1);
        const name: string = JSON.parse(roh.slice(token.index, struktur.lastIndex));
        if (!namen || namen.has(name)) return false;
        namen.add(name);
        break;
      }
    }
    // Das Nachweisformat benötigt nur wenige Ebenen. Fremde Verschachtelung begrenzen.
    if (ebene.length > 64) return false;
  }
  return true;
}

export function gruenerVerifyNachweis(lesen: () => string | null): GruenerNachweis | null {
  let nachweis: unknown;
  try {
    const roh = lesen();
    if (typeof roh !== "string") return null;
    nachweis = JSON.parse(roh);
    if (!eindeutigeSchluessel(roh)) return null;
  } catch { return null; } // Auch Lese-, Stat- und Schließfehler bleiben auf diese Quelle begrenzt.
  if (!objekt(nachweis) || !istCommitSha(nachweis.sha) || nachweis.ok !== true ||
      !Array.isArray(nachweis.results) || nachweis.results.length === 0) return null;
  const checks = new Map<string, string>();
  for (const ergebnis of nachweis.results) {
    if (!objekt(ergebnis) || !nichtLeer(ergebnis.name) || !nichtLeer(ergebnis.cmd) ||
        ergebnis.exit !== 0 || typeof ergebnis.tail !== "string" || checks.has(ergebnis.name)) return null;
    checks.set(ergebnis.name, ergebnis.cmd);
  }
  return { sha: nachweis.sha, checks };
}

export function verifyAbweichung(soll: ReadonlyMap<string, string>, ist: ReadonlyMap<string, string>): string | null {
  if (!soll.size) return "Das Setup schreibt keine Pflicht-Checks vor.";
  for (const name of soll.keys()) {
    if (!ist.has(name)) return `Im Nachweis der Pflicht-Checks fehlt ${JSON.stringify(name)}.`;
  }
  for (const [name, befehl] of ist) {
    if (!soll.has(name)) return `Im Nachweis der Pflicht-Checks steht unerwartet ${JSON.stringify(name)}.`;
    if (soll.get(name) !== befehl) return `Der Befehl für ${JSON.stringify(name)} stimmt nicht mit dem Setup überein.`;
  }
  return null;
}
