// Startangaben des Runners für die Zeile `runner:started`: welcher Code geladen ist und welche Parallelität je Repo gilt.
// Läuft genau einmal beim Start. git kommt von außen (im Test gegen einen Test-Checkout oder gefälscht).
// Die Naht ist für weitere Startangaben gedacht (z. B. Image-ID über einen zusätzlichen Docker-Aufruf in `StartInfoIo`).

/** Aufrufe, die die Startangaben brauchen. Fehler kommen als geworfener Error mit Meldung. */
export type StartInfoIo = {
  git: (args: string[]) => Promise<string>;
};

/** Was aus der Config in die Startangaben geht */
export type StartInfoConfig = { maxParallelPerRepo?: number };

export type StartInfo = {
  /** Volle SHA des eigenen Checkouts, null wenn nicht lesbar */
  codeCommit: string | null;
  /** Ungespeicherte Änderungen im Checkout, null wenn nicht lesbar */
  codeDirty: boolean | null;
  /** Kurzer Grund, warum codeCommit/codeDirty fehlen (ohne Pfade und Zugangsdaten) */
  codeInfoError?: string;
  maxParallelPerRepo: number | null;
};

/** Kürzt eine Fehlermeldung auf eine Zeile ohne URLs, Pfade und Zugangsdaten. */
export function shortReason(message: string): string {
  const line = message.split("\n").map((l) => l.trim()).find((l) => l) ?? "";
  const cleaned = line
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\S*@\S+/g, "<…>")
    .replace(/(^|[\s'"(=:])(?:~|\.{0,2})\/[^\s'"]*/g, "$1<pfad>")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)\S+/g, "<…>");
  const s = cleaned || "unbekannter Fehler";
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

/** Liest Commit und Änderungsstand des Checkouts `codeDir` (nur lesend, ohne Netz). Wirft nie. */
export async function startInfo(cfg: StartInfoConfig, codeDir: string, io: StartInfoIo): Promise<StartInfo> {
  const maxParallelPerRepo = typeof cfg.maxParallelPerRepo === "number" ? cfg.maxParallelPerRepo : null;
  try {
    const head = (await io.git(["-C", codeDir, "rev-parse", "HEAD"])).trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw new Error("rev-parse HEAD lieferte keine Commit-SHA");
    const status = await io.git(["-C", codeDir, "status", "--porcelain"]);
    return { codeCommit: head, codeDirty: status.trim() !== "", maxParallelPerRepo };
  } catch (e) {
    return { codeCommit: null, codeDirty: null, codeInfoError: shortReason(e instanceof Error ? e.message : String(e)), maxParallelPerRepo };
  }
}
