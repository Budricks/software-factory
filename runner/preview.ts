export type PreviewState = { sha: string; slot: number; running: boolean; status: string; finishedAt: string };

const RETRY_DELAY_MS = 30 * 60_000;

/** Nur definitiv beendete Container geben ihren Slot frei. */
export function previewSlots(previews: PreviewState[]): number[] {
  return [...new Set(previews.filter((p) => p.status !== "exited").map((p) => p.slot))].sort((a, b) => a - b);
}

export function previewRemovalReason(p: PreviewState, wantedSha: string | undefined, now: number) {
  if (!wantedSha) return "kein offener PR";
  if (wantedSha !== p.sha) return "neuer Stand";
  if (p.running) return undefined;
  // Docker behält bis zum nächsten Versuch den Befund und dessen Zeitstempel auch über Runner-Neustarts.
  if (p.status === "exited" && now - Date.parse(p.finishedAt) < RETRY_DELAY_MS) return undefined;
  return "abgestürzt";
}

// ---------- Versuchsgrenze je (Repo, Issue) und PR-Head-SHA ----------

/** Höchstens so viele beendete App-Container je PR-Head-SHA, danach wird die Vorschau aufgegeben. */
export const MAX_PREVIEW_ATTEMPTS = 2;

export type PreviewPhase = "Installation" | "Start";
/** Befund eines beendeten Containers: nur Metadaten, nie Log-Inhalte oder Umgebungswerte. */
export type PreviewExit = { id: string; exitCode: number; oomKilled: boolean; phase?: PreviewPhase };
/**
 * Dauerhafter Vorschau-Zustand eines Issues (Datei unter dataDir/state). Gilt nur für genau diese PR-Nummer und
 * diesen Head-SHA; `counted` hält die IDs der bereits gezählten Container, damit jeder genau einmal zählt.
 * `disabled`: Die setup.json dieses SHA sieht keine Vorschau vor (kein erneutes Klonen bis zum nächsten Commit).
 * `notified`: Die Meldung zu `gaveUp` bzw. `disabled` steht erfolgreich im PR-Kommentar; erst dann wird keiner mehr angelegt.
 */
export type PreviewRecord = {
  pr: number; sha: string; counted: string[]; gaveUp: boolean; disabled?: boolean; notified?: boolean;
  last?: { exitCode: number; oomKilled: boolean; phase?: PreviewPhase };
};

/** Gespeicherten Zustand übernehmen, wenn er zu PR und SHA passt; sonst (neuer Stand, anderer PR, unlesbar) bei null beginnen. */
export function previewRecordFor(stored: unknown, pr: { number: number; sha: string }): PreviewRecord {
  const s = stored as Partial<PreviewRecord> | null | undefined;
  if (s && typeof s === "object" && s.pr === pr.number && s.sha === pr.sha && Array.isArray(s.counted) &&
    s.counted.every((id) => typeof id === "string") && typeof s.gaveUp === "boolean" &&
    (s.disabled === undefined || typeof s.disabled === "boolean") && (s.notified === undefined || typeof s.notified === "boolean")) {
    return s as PreviewRecord;
  }
  return { pr: pr.number, sha: pr.sha, counted: [], gaveUp: false };
}

/** Zählt einen beendeten Container einmal. `gaveUpNow` ist nur beim Übergang zu „aufgegeben“ wahr. */
export function countPreviewExit(r: PreviewRecord, exit: PreviewExit): { record: PreviewRecord; gaveUpNow: boolean } {
  if (r.counted.includes(exit.id)) return { record: r, gaveUpNow: false };
  const { id, ...last } = exit;
  const counted = [...r.counted, id];
  const gaveUpNow = !r.gaveUp && counted.length >= MAX_PREVIEW_ATTEMPTS;
  return { record: { ...r, counted, gaveUp: r.gaveUp || gaveUpNow, last }, gaveUpNow };
}

export function previewGaveUpText(r: PreviewRecord): string {
  const parts = [`Exitcode ${r.last?.exitCode ?? "unbekannt"}`];
  if (r.last?.oomKilled) parts.push("Speichergrenze erreicht");
  if (r.last?.phase) parts.push(`Phase: ${r.last.phase}`);
  parts.push(`nach ${r.counted.length} Versuchen`);
  return `Vorschau konnte nicht starten (${parts.join(", ")}). Kein weiterer Versuch bis zum nächsten Commit.`;
}

export const PREVIEW_DISABLED_TEXT = "Für dieses Projekt ist keine Vorschau vorgesehen.";

/**
 * Hinweistext, wenn für diesen SHA kein Container mehr startet (keine Vorschau vorgesehen oder aufgegeben);
 * sonst `undefined`.
 */
export function previewBlockedText(r: PreviewRecord): string | undefined {
  return r.disabled ? PREVIEW_DISABLED_TEXT : r.gaveUp ? previewGaveUpText(r) : undefined;
}

/**
 * `.factory/setup.json` des PR-Heads (fremder Inhalt): Nur ein ausdrücklich leerer oder auf `false` gesetzter
 * Schlüssel `preview` heißt „keine Vorschau vorgesehen“. Fehlt die Datei oder der Schlüssel, ist das JSON ungültig
 * oder anders geformt, bleibt es beim npm-Standard.
 */
export function previewDisabledBySetup(raw: string | null): boolean {
  if (raw === null) return false;
  let setup: unknown;
  try { setup = JSON.parse(raw); } catch { return false; }
  if (!setup || typeof setup !== "object" || Array.isArray(setup) || !Object.hasOwn(setup, "preview")) return false;
  const value = (setup as { preview: unknown }).preview;
  return value === "" || value === false;
}

/** Phasenmarke von image/preview.sh: nur bekannte Werte, alles andere gilt als unbestimmt. */
export function previewPhase(raw: string | null): PreviewPhase | undefined {
  const v = raw?.trim();
  return v === "install" ? "Installation" : v === "start" ? "Start" : undefined;
}
