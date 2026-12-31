// factory-stats: Auswertung aller Factory-Läufe aus /var/lib/software-factory/metrics.jsonl
// Weil jede Aufgabe denselben Ablauf durchläuft, lässt sich messen, ob eine Änderung
// (Playbook, Skills, Modell) etwas bringt.
//
//   factory-stats                 alle Läufe
//   factory-stats --tage 7        nur die letzten 7 Tage
//   factory-stats --repo name     nur ein Repo (Teil des Namens reicht)
//   factory-stats --seit 2026-11-12 [--bis 2026-11-19]   Zeitraum, z. B. vor/nach einer Playbook-Änderung
//   factory-stats --json          Rohdaten zusammengefasst als JSON

import { existsSync, readFileSync } from "node:fs";
import { sumKnown, sumUsage, type Usage } from "../runner/usage.ts";

// Felder ab #10 (provider, usage, costEstimateUsd …) fehlen in Altzeilen: ohne provider = Claude, ohne usage = unbekannt
type Run = {
  t: string; repo: string; issue: number; phase: "check" | "build" | "accept" | "codex"; mode?: string;
  status: string; seconds: number | null; turns: number | null; costUsd: number | null; model?: string;
  provider?: string; requestedModel?: string | null; reportedModel?: string | null; usage?: Usage | null; costEstimateUsd?: number | null;
  /** false: usage des Laufs ist nur eine Untergrenze (ein Aufruf ohne Verbrauchsangabe) */
  usageComplete?: boolean; job?: string;
};

const file = process.env.FACTORY_METRICS ?? "/var/lib/software-factory/metrics.jsonl";
const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const days = Number(arg("--tage") ?? 0);
const repoFilter = arg("--repo");
const since = arg("--seit"), until = arg("--bis");

if (!existsSync(file)) { console.log(`Noch keine Daten (${file} fehlt).`); process.exit(0); }
let runs: Run[] = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
if (days > 0) runs = runs.filter((r) => Date.now() - Date.parse(r.t) <= days * 86400000);
if (repoFilter) runs = runs.filter((r) => r.repo.includes(repoFilter));
if (since) runs = runs.filter((r) => r.t >= since);
if (until) runs = runs.filter((r) => r.t < until);
if (runs.length === 0) { console.log("Keine Läufe im gewählten Zeitraum."); process.exit(0); }

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const avg = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);
const median = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const min = (sec: number) => `${(sec / 60).toFixed(1).replace(".", ",")} Min.`;
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)} %` : "–");
const usd = (x: number) => `${x.toFixed(2).replace(".", ",")} $`;

const byPhase = (p: Run["phase"]) => runs.filter((r) => r.phase === p);
const checks = byPhase("check"), builds = byPhase("build"), accepts = byPhase("accept");

// Pro Aufgabe (Repo + Issue): reine Laufzeit aller Läufe, bis Review erreicht wurde (mit oder ohne bestandene Abnahme)
// Codex-Prüfungen (#172) laufen danach auf dem Host und zählen nicht als Agent-Lauf; Tokens und Kosten stehen je Anbieter und Auftrag
const codex = byPhase("codex"), agentRuns = runs.filter((r) => r.phase !== "codex");
const tasks = new Map<string, Run[]>();
for (const r of agentRuns) tasks.set(`${r.repo}#${r.issue}`, [...(tasks.get(`${r.repo}#${r.issue}`) ?? []), r]);
const finished = [...tasks.values()].filter((rs) => rs.some((r) => r.status === "review" || r.status === "unresolved"));
const taskSeconds = finished.map((rs) => sum(rs.map((r) => r.seconds ?? 0)));

// Abnahme: beim ersten Versuch bestanden?
const firstAccept = [...tasks.values()].map((rs) => rs.find((r) => r.phase === "accept")).filter(Boolean) as Run[];
const firstPass = firstAccept.filter((r) => r.status === "review").length;

const summary = {
  laeufe: agentRuns.length,
  aufgabenBisReview: finished.length,
  laufzeitProAufgabeMedianSek: median(taskSeconds),
  laufzeitProAufgabeSchnittSek: avg(taskSeconds),
  pruefung: { laeufe: checks.length, freigegeben: checks.filter((r) => r.status === "approved").length, rueckfrage: checks.filter((r) => r.status === "question").length, abgelehnt: checks.filter((r) => r.status === "rejected").length },
  entwicklung: { laeufe: builds.length, schnittSek: avg(builds.map((r) => r.seconds ?? 0)), schnittSchritte: avg(builds.map((r) => r.turns ?? 0)), aenderungswuensche: builds.filter((r) => r.mode === "change-request").length, rueckgabenAusAbnahme: builds.filter((r) => r.mode === "rework").length },
  abnahme: { laeufe: accepts.length, bestanden: accepts.filter((r) => r.status === "review").length, zurueckgegeben: accepts.filter((r) => r.status === "working").length, nichtBestandenMensch: accepts.filter((r) => r.status === "unresolved").length, beimErstenMalBestanden: firstPass, mitAbnahme: firstAccept.length },
  fehlgeschlagen: runs.filter((r) => r.status === "failed").length,
  ...(codex.length ? { codex: {
    laeufe: codex.length, ...Object.fromEntries(Object.entries({ pass: "codex-pass", fail: "codex-fail", unklar: "codex-unklar", nichtAusgefuehrt: "codex-nicht-ausgefuehrt", verworfen: "codex-verworfen" })
      .map(([k, status]) => [k, codex.filter((r) => r.status === status).length])),
    schnittSek: avg(codex.flatMap((r) => r.seconds ?? [])),
  } as Record<string, number> } : {}),
  // Summe der gemeldeten Beträge; null, wenn kein Lauf einen gemeldet hat (unbekannt, nicht 0)
  kostenGegenwertUsd: sumKnown(runs.map((r) => r.costUsd)).value,
  anbieter: byProvider(),
  auftraege: byJob(),
};

/** Verbrauch je Auftrag (`job`, sonst Repo#Issue), summiert über alle Läufe und Wiederaufnahmen. */
function byJob() {
  const groups = new Map<string, Run[]>();
  for (const r of runs) { const j = r.job ?? `${r.repo}#${r.issue}`; groups.set(j, [...(groups.get(j) ?? []), r]); }
  const out: Record<string, { laeufe: number; anbieter: string[]; tokens: ReturnType<typeof sumUsage>; kostenSchaetzungUsd: { value: number | null; complete: boolean } }> = {};
  for (const [j, rs] of groups) {
    const est = sumKnown(rs.map((r) => r.costEstimateUsd));
    out[j] = {
      laeufe: rs.length, anbieter: [...new Set(rs.map((r) => r.provider ?? "claude"))],
      tokens: sumUsage(rs.map((r) => r.usage), rs.map((r) => r.usageComplete === false)),
      kostenSchaetzungUsd: { ...est, value: est.value === null ? null : Math.round(est.value * 1e6) / 1e6 },
    };
  }
  return out;
}

/** Verbrauch und Kosten je Anbieter, summiert über alle Läufe (auch Wiederaufnahmen). Unbekannte Teile → complete: false. */
function byProvider() {
  const out: Record<string, { laeufe: number; modelle: Record<string, number>; tokens: ReturnType<typeof sumUsage>;
    kostenGemeldetUsd: { value: number | null; complete: boolean }; kostenSchaetzungUsd: { value: number | null; complete: boolean } }> = {};
  const groups = new Map<string, Run[]>();
  for (const r of runs) { const p = r.provider ?? "claude"; groups.set(p, [...(groups.get(p) ?? []), r]); }
  const round = (k: { value: number | null; complete: boolean }) => ({ ...k, value: k.value === null ? null : Math.round(k.value * 1e6) / 1e6 });
  for (const [p, rs] of groups) {
    const modelle: Record<string, number> = {};
    for (const r of rs) { const m = r.requestedModel ?? r.model ?? "unbekannt"; modelle[m] = (modelle[m] ?? 0) + 1; }
    out[p] = {
      laeufe: rs.length, modelle,
      tokens: sumUsage(rs.map((r) => r.usage), rs.map((r) => r.usageComplete === false)),
      kostenGemeldetUsd: round(sumKnown(rs.map((r) => r.costUsd))),
      kostenSchaetzungUsd: round(sumKnown(rs.map((r) => r.costEstimateUsd))),
    };
  }
  return out;
}

if (process.argv.includes("--json")) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }

const zeitraum = since || until ? `${since ?? "Anfang"} bis ${until ?? "heute"}` : days > 0 ? `letzte ${days} Tage` : "gesamt";
console.log(`\nSoftware Factory · Auswertung (${zeitraum}${repoFilter ? `, Repo: ${repoFilter}` : ""})\n`);
console.log(`Läufe insgesamt              ${summary.laeufe}`);
console.log(`Aufgaben bis Review          ${summary.aufgabenBisReview}`);
console.log(`Laufzeit pro Aufgabe         Median ${min(summary.laufzeitProAufgabeMedianSek)} · Schnitt ${min(summary.laufzeitProAufgabeSchnittSek)}`);
console.log(`\nPrüfung                      ${checks.length} Läufe`);
console.log(`  freigegeben                ${summary.pruefung.freigegeben} (${pct(summary.pruefung.freigegeben, checks.length)})`);
console.log(`  Rückfrage                  ${summary.pruefung.rueckfrage} (${pct(summary.pruefung.rueckfrage, checks.length)})`);
console.log(`  abgelehnt                  ${summary.pruefung.abgelehnt} (${pct(summary.pruefung.abgelehnt, checks.length)})`);
console.log(`\nEntwicklung                  ${builds.length} Läufe · Schnitt ${min(summary.entwicklung.schnittSek)} · ${Math.round(summary.entwicklung.schnittSchritte)} Schritte`);
console.log(`  davon Änderungswünsche     ${summary.entwicklung.aenderungswuensche}`);
console.log(`  davon Rückgaben Abnahme    ${summary.entwicklung.rueckgabenAusAbnahme}`);
console.log(`\nAbnahme                      ${accepts.length} Läufe`);
console.log(`  beim ersten Mal bestanden  ${firstPass} von ${firstAccept.length} (${pct(firstPass, firstAccept.length)})`);
console.log(`  zurückgegeben              ${summary.abnahme.zurueckgegeben}`);
console.log(`  nicht bestanden (du entsch.) ${summary.abnahme.nichtBestandenMensch}`);
if (summary.codex) {
  const x = summary.codex;
  console.log(`\nCodex-Prüfung                ${x.laeufe} Läufe · Schnitt ${min(x.schnittSek)}`);
  console.log(`  PASS / FAIL / unklar       ${x.pass} / ${x.fail} / ${x.unklar}`);
  console.log(`  nicht ausgeführt           ${x.nichtAusgefuehrt} · verworfen ${x.verworfen}`);
}
console.log(`\nFehlgeschlagen               ${summary.fehlgeschlagen}`);

// Je Anbieter: unbekannte Werte heißen „unbekannt“, Teilsummen „mind.“ (einige Läufe ohne Angabe)
const UNKNOWN = "unbekannt";
const tok = (x: number | null) => (x === null ? UNKNOWN : x.toLocaleString("de-DE"));
const amount = (k: { value: number | null; complete: boolean }) =>
  k.value === null ? UNKNOWN : `${k.complete ? "" : "mind. "}${usd(k.value)}`;
const LABELS: Record<string, string> = { claude: "Claude", openai: "OpenAI", codex: "Codex" };
for (const [p, a] of Object.entries(summary.anbieter)) {
  console.log(`\nAnbieter ${(LABELS[p] ?? p).padEnd(19)} ${a.laeufe} Läufe · Modelle: ${Object.entries(a.modelle).map(([m, n]) => `${m} (${n})`).join(", ")}`);
  const u = a.tokens.usage;
  if (!u) console.log(`  Tokens                     ${UNKNOWN}`);
  else {
    const note = a.tokens.complete ? "" : ` · unvollständig (${a.tokens.unknownParts} von ${a.tokens.parts} Läufen ohne Angabe oder Teilangaben)`;
    console.log(`  Tokens                     Eingabe ${tok(u.inputTokens)} (davon Cache gelesen ${tok(u.cachedInputTokens)}, geschrieben ${tok(u.cacheWriteTokens)})` +
      ` · Ausgabe ${tok(u.outputTokens)} (davon Reasoning ${tok(u.reasoningTokens)})${note}`);
  }
  console.log(`  Kosten gemeldet            ${amount(a.kostenGemeldetUsd)}${p === "claude" && a.kostenGemeldetUsd.value !== null ? "  · API-Preis-Gegenwert, läuft über dein Abo, zählt gegen dessen Limits" : ""}`);
  console.log(`  Kosten-Schätzung           ${amount(a.kostenSchaetzungUsd)}${a.kostenSchaetzungUsd.value !== null ? "  · Schätzung aus der Preistabelle der Config, keine Abrechnung" : ""}`);
}
console.log(`\nJe Auftrag (alle Läufe inkl. Wiederaufnahmen)`);
for (const [j, a] of Object.entries(summary.auftraege)) {
  const u = a.tokens.usage;
  const tokens = !u ? UNKNOWN : `${a.tokens.complete ? "" : "mind. "}${tok(u.totalTokens)} Tokens${a.tokens.complete ? "" : " (unvollständig)"}`;
  console.log(`  ${j.padEnd(26)} ${a.laeufe} Läufe · ${a.anbieter.map((p) => LABELS[p] ?? p).join("/")} · ${tokens} · Schätzung ${amount(a.kostenSchaetzungUsd)}`);
}
console.log("");
