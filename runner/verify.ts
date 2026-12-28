// Eingabegrenze für den vom Job geschriebenen Pflichtcheck-Nachweis.
const objekt = (wert: unknown): wert is Record<string, unknown> =>
  wert !== null && typeof wert === "object" && !Array.isArray(wert);
const nichtLeer = (wert: unknown): wert is string => typeof wert === "string" && wert.trim().length > 0;

type GruenerNachweis = { sha: string; checks: ReadonlyMap<string, string> };

export function istCommitSha(wert: unknown): wert is string {
  return typeof wert === "string" && (wert.length === 40 || wert.length === 64) && !/[^0-9a-f]/.test(wert);
}

// Auf syntaktisch gültigem JSON: doppelte dekodierte Schlüssel auf jeder Ebene
// abweisen und Exitcodes in results[] in ihrer ursprünglichen Darstellung prüfen.
function eindeutigerRohtext(roh: string): boolean {
  const ebene: ({ namen: Set<string>; ergebnis: boolean } | "results" | null)[] = [];
  const struktur = /["{}\[\]]/g;
  const stringToken = /["\\]/g;
  const doppelpunkt = /[ \t\r\n]*:/y;
  const arrayAnfang = /[ \t\r\n]*\[/y;
  const exitNull = /[ \t\r\n]*0[ \t\r\n]*(?=[,}])/y;
  let resultsAnfang = -1;
  for (let token; (token = struktur.exec(roh)) !== null;) {
    switch (token[0]) {
      case "{": ebene.push({ namen: new Set(), ergebnis: ebene.at(-1) === "results" }); break;
      case "[": ebene.push(token.index === resultsAnfang ? "results" : null); break;
      case "}": case "]": ebene.pop(); break;
      case '"': {
        stringToken.lastIndex = struktur.lastIndex;
        let ende;
        while ((ende = stringToken.exec(roh))?.[0] === "\\") stringToken.lastIndex++;
        if (!ende) return false;
        struktur.lastIndex = doppelpunkt.lastIndex = stringToken.lastIndex;
        if (!doppelpunkt.test(roh)) break;
        const objektEbene = ebene.at(-1);
        const name: string = JSON.parse(roh.slice(token.index, struktur.lastIndex));
        if (!objektEbene || objektEbene === "results" || objektEbene.namen.has(name)) return false;
        objektEbene.namen.add(name);
        if (ebene.length === 1 && name === "results") {
          arrayAnfang.lastIndex = doppelpunkt.lastIndex;
          if (arrayAnfang.test(roh)) resultsAnfang = arrayAnfang.lastIndex - 1;
        }
        if (objektEbene.ergebnis && name === "exit") {
          // Verify schreibt eine Ganzzahl. JSON.parse allein rundet z. B. 1e-324 auf 0.
          exitNull.lastIndex = doppelpunkt.lastIndex;
          if (!exitNull.test(roh)) return false;
        }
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
    if (!eindeutigerRohtext(roh)) return null;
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
