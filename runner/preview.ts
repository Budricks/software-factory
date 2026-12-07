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
