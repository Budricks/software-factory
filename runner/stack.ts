// Stapelentscheidung und Nachzug; GitHub, Git und der dauerhafte Zustand liegen hinter den IO-Grenzen.
import { randomUUID } from "node:crypto";
export type StackPr = { number: number; head: string; sha: string; base: string; state: "open" | "closed" | "merged"; mergeSha?: string; body: string };
export type Card = { deps: number[]; pr?: StackPr; sha?: string; stopped?: boolean };
export type Basis = { branch: string; predecessor?: number; sha?: string; reason?: string; question?: boolean };
export const factoryBranch = (n: number) => `factory/${n}`;
export const isSha = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{40}$/.test(x) && !/^0+$/.test(x);

export function explicitDependencies(body: string, repo: string): number[] | undefined {
  const lines = body.split(/\r?\n/);
  const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
  let level = 0, fence: string | undefined;
  const numbers = new Set<number>();
  for (const line of lines) {
    const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence) continue;
    const h = heading.exec(line);
    const section = h && /^(Abhängigkeit(en)?|Vorgänger)$/i.test(h[2].replace(/[*_:]/g, "").trim());
    if (level && h && (h[1].length <= level || section)) break;
    if (section) { level = h![1].length; continue; }
    if (!level || h) continue;
    for (const m of line.matchAll(/https?:\/\/[^\s<>()]+\/issues\/(\d+)|([\w.-]+\/[\w.-]+)?#(\d+)/g)) {
      if (m[1] && !m[0].toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/issues/`)) continue;
      if (m[2] && m[2].toLowerCase() !== repo.toLowerCase()) continue;
      numbers.add(Number(m[1] ?? m[3]));
    }
    const bare = line.match(/^\s*(?:[-*]\s+)?(\d+)\s*$/);
    if (bare) numbers.add(Number(bare[1]));
  }
  return level ? [...numbers].filter((n) => Number.isSafeInteger(n) && n > 0) : undefined;
}

export const dependencies = (body: string, fallback: number[], repo: string) => explicitDependencies(body, repo) ?? fallback;

export function nextTarget(pr: StackPr, standard: string): Basis | undefined {
  if (pr.state !== "merged") return;
  if (pr.base === standard) return { branch: standard };
  const id = /^factory\/([1-9]\d*)$/.exec(pr.base);
  if (id && Number.isSafeInteger(Number(id[1]))) return { branch: pr.base, predecessor: Number(id[1]) };
}

export async function selectBase(child: number, deps: number[], standard: string, load: (n: number) => Promise<Card>): Promise<Basis> {
  type Link = { n: number; branch: string; sha: string };
  const memo = new Map<number, Link[]>();
  const active = new Set([child]);
  let reads = 0, question = false;
  const unsure = (msg: string): never => { question = true; throw Error(msg); };
  const chain = async (numbers: number[]): Promise<Link[]> => {
    let longest: Link[] = [];
    for (const n of numbers) {
      const other = await visit(n);
      if (!other.slice(0, longest.length).every((l, i) => l.n === longest[i].n)) throw Error("Vorgänger auf verschiedenen Stapeln");
      if (other.length > longest.length) longest = other;
    }
    return longest;
  };
  const visit = async (n: number): Promise<Link[]> => {
    if (active.has(n)) return unsure(`Zyklus bei Vorgänger #${n}`);
    if (memo.has(n)) return memo.get(n)!;
    if (++reads > 50 || active.size > 10) throw Error("Abhängigkeitskette nicht vollständig prüfbar");
    active.add(n);
    let c: Card;
    try { c = await load(n); } catch { return unsure(`Vorgänger #${n} ist nicht eindeutig ermittelbar`); }
    let result: Link[];
    if (c.pr?.state === "merged") {
      const target = nextTarget(c.pr, standard);
      if (!target) return unsure(`Merge-Ziel von Vorgänger #${n} ist nicht eindeutig`);
      result = target.predecessor ? await visit(target.predecessor) : [];
    } else {
      if (c.stopped || c.pr?.state === "closed") return unsure(`Vorgänger #${n} ist geschlossen oder abgelehnt ohne Merge`);
      const parents = await chain(c.deps);
      const branch = c.pr?.head ?? factoryBranch(n);
      if (!isSha(c.sha)) throw Error(`Vorgänger #${n}: Zweig ${branch} noch nicht verfügbar`);
      if (c.pr && (c.pr.sha !== c.sha || c.pr.base !== (parents.at(-1)?.branch ?? standard))) {
        throw Error(`Vorgänger #${n}: PR und Stapelbasis stimmen noch nicht überein`);
      }
      result = [...parents, { n, branch, sha: c.sha }];
      if (result.length >= 3) throw Error("Stapel tiefer als drei Ebenen");
    }
    active.delete(n);
    memo.set(n, result);
    return result;
  };
  try {
    const leaf = (await chain(deps)).at(-1);
    return leaf ? { branch: leaf.branch, predecessor: leaf.n, sha: leaf.sha } : { branch: standard };
  } catch (e) { return { branch: standard, reason: (e as Error).message, question }; }
}

export type Move = {
  child: number; pr: number; from: string; to: string; head: string; oldBase: string; targetSha: string; mergeSha: string;
  predecessor?: number;
  /** Vor dem ersten Remote-Schreibvorgang journalisiert. Unklarer Ausgang verlangt eine Bestätigung. */
  pushedSha?: string;
  journal?: string;
};
export type PreparedPush = { sha: string; push(): Promise<void>; cleanup(): void };
type MoveIo = {
  read(): Promise<StackPr | undefined>; ref(branch: string): Promise<string>;
  save(move: Move): void; prepare(move: Move): Promise<PreparedPush>; edit(pr: number, target: string): Promise<void>;
};

/** Ein Schritt, keine Kaskade und kein Rollback. Bei Wiederaufnahme wird niemals erneut gepusht. */
export async function moveStack(move: Move, io: MoveIo, confirmed = false): Promise<string | undefined> {
  const branch = factoryBranch(move.child);
  let prepared: PreparedPush | undefined;
  const check = async (head: string, target: string, allowDone = false) => {
    const pr = await io.read();
    if (!pr || pr.state !== "open") throw Error("PR nicht mehr offen");
    if (pr.number !== move.pr || pr.head !== branch || pr.sha !== head || (pr.base !== target && !(allowDone && pr.base === move.to))) {
      throw Error("PR-Zuordnung, Kopf oder Ziel hat sich geändert");
    }
    if (await io.ref(branch) !== head || await io.ref(move.to) !== move.targetSha) throw Error("Zweigstand hat sich geändert");
    return pr.base;
  };
  let planned = move;
  try {
    if (move.pushedSha) {
      if (!confirmed) throw Error("Bestätigte Fortsetzung fehlt");
      if (await check(move.pushedSha, move.from, true) === move.to) return;
    } else {
      await check(move.head, move.from);
      prepared = await io.prepare(move);
      await check(move.head, move.from);
      planned = { ...move, pushedSha: prepared.sha, journal: randomUUID() };
      io.save(planned);
      if (prepared.sha !== move.head) await prepared.push();
      // PR-Metadaten können dem Push kurz nachlaufen. Ist der Stand nicht eindeutig, nicht schreiben.
      await check(prepared.sha, move.from);
    }
    await io.edit(move.pr, move.to);
    await check(planned.pushedSha!, move.to);
  } catch (e) {
    return `PR #${move.pr}; Zweig ${branch}; Ausgangs-SHA ${move.head}; geplanter Zweig-SHA ${planned.pushedSha ?? move.head}; ` +
      `Ziel ${move.from} → ${move.to} (${move.targetSha}). ${(e as Error).message}` +
      (planned.journal ? ` Nachzug-ID: ${planned.journal}.` : "");
  } finally { prepared?.cleanup(); }
}
