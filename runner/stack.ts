// Stapelentscheidung und Nachzug; GitHub, Git und der dauerhafte Zustand liegen hinter den IO-Grenzen.
import { randomUUID } from "node:crypto";
export type StackPr = { number: number; head: string; sha: string; base: string; state: "open" | "closed" | "merged"; mergeSha?: string; body: string; externalHead?: boolean };
export type Card = { deps: number[]; pr?: StackPr; sha?: string; stopped?: boolean; running?: boolean };
/** Ein fehlgeschlagener Leseabruf ist kein fachlich uneindeutiger Stapel. */
export class StackReadError extends Error {}
/** GitHub nennt mehrere PRs zum selben Zweig. Anders als ein Lesefehler vergeht das nicht von selbst. */
export class PrNotUnique extends Error {}
/** Der Push steht am Remote, GitHubs PR-Kopf läuft aber noch nach. */
class PrHeadPending extends StackReadError {}
export type Basis = { branch: string; predecessor?: number; sha?: string; reason?: string; question?: boolean };
export const factoryBranch = (n: number) => `factory/${n}`;
export const isSha = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{40}$/.test(x) && !/^0+$/.test(x);

export function explicitDependencies(body: string, repo: string, legacy = false): number[] | undefined {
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
    const title = h?.[2].replace(/[*_:]/g, "").trim();
    const predecessor = /^Vorgänger$/i.test(title ?? "");
    const alias = /^Abhängigkeit(en)?$/i.test(title ?? "");
    if (level && h && (h[1].length <= level || predecessor || alias)) break;
    if (predecessor || (legacy && alias)) { level = h![1].length; continue; }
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

export const stoppedPredecessor = (n: number) => `Vorgänger #${n} ist geschlossen oder abgelehnt ohne Merge. ` +
  `Abhängigkeit aus dem Kartentext und gegebenenfalls aus „blocked by“ entfernen oder den Vorgänger durch einen gemergten PR abschließen ` +
  `(falls nötig zuerst wieder öffnen). Eine Bestätigung allein ersetzt keinen Merge.`;

export async function nextTarget(pr: StackPr, standard: string, deps: number[], load: (n: number) => Promise<Card>): Promise<Basis | undefined> {
  let reads = 0;
  const active = new Set<number>();
  async function resolve(merged: StackPr, numbers: number[]): Promise<Basis | undefined> {
    if (merged.state !== "merged") return;
    if (merged.base === standard) return { branch: standard };
    const matches = new Set<number>();
    for (const n of new Set(numbers)) {
      if (++reads > 50 || active.size >= 10 || active.has(n)) throw Error("Abhängigkeit des Zwischenziels nicht vollständig prüfbar");
      const card = await load(n);
      const head = card.pr?.head ?? (isSha(card.sha) ? factoryBranch(n) : undefined);
      if (head === merged.base) {
        matches.add(n); // Der tatsächliche Zweig gilt, auch wenn dessen PR inzwischen weitergemergt wurde.
      } else if (card.pr?.state === "merged" && card.pr.base !== standard) {
        // Eine bereits ins Zwischenziel gemergte Abhängigkeit kann dieses Ziel vermittelt haben.
        active.add(n);
        const inherited = await resolve(card.pr, card.deps);
        active.delete(n);
        if (!inherited) throw Error(`Merge-Ziel von Vorgänger #${n} ist nicht eindeutig`);
        if (inherited.branch === merged.base && inherited.predecessor) matches.add(inherited.predecessor);
      }
    }
    if (matches.size === 1) return { branch: merged.base, predecessor: [...matches][0] };
  }
  return resolve(pr, deps);
}

/** `awaitsPass`: Die Basis ist vollständig bestimmt, nur ein Codex-PASS fehlt. `reason` ist dann auch gesetzt: Es darf kein Lauf starten. */
export type SelectedBasis = Basis & { openPredecessors?: number[]; awaitsPass?: true };
/** Regeln je Stellung der Codex-Prüfstation (docs/stapelzweige.md). Ohne Angabe: Station aus. */
export type StackRules = {
  /** Höchstens so viele Karten im Stapel, einschließlich der neuen Folgekarte */
  maxCards?: 3 | 4;
  /** Hat genau dieser Kopf des Vorgänger-PRs ein PASS? Ohne Angabe ist keines nötig. */
  passBlocker?: () => string | null;
  hasPass?: (n: number, pr: number, sha: string) => boolean;
};

type BranchContains = (commit: string, branch: string, head?: string) => Promise<boolean>;

/** PR-Ziel und Merge-Status allein sagen nicht, was der Zweig heute enthält. */
export const mergeIncluded = async (mergeSha: string | undefined, branch: string, contains: BranchContains, head?: string): Promise<boolean> =>
  isSha(mergeSha) && await contains(mergeSha, branch, head);

export async function selectBase(child: number, deps: number[], standard: string, load: (n: number) => Promise<Card>, contains: BranchContains,
  { maxCards = 3, hasPass, passBlocker }: StackRules = {}): Promise<SelectedBasis> {
  type Link = { n: number; branch: string; sha: string; pr: number };
  const memo = new Map<number, Link[]>();
  const active = new Set([child]);
  const cards = new Map<number, Promise<Card>>();
  const read = (n: number) => {
    if (!cards.has(n)) {
      if (cards.size >= 50) throw Error("Abhängigkeitskette nicht vollständig prüfbar");
      cards.set(n, load(n));
    }
    return cards.get(n)!;
  };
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
    try { c = await read(n); } catch (e) {
      if (e instanceof StackReadError) throw e;
      return unsure(`Vorgänger #${n} ist nicht eindeutig ermittelbar`);
    }
    let result: Link[];
    if (c.pr?.state === "merged") {
      if (await mergeIncluded(c.pr.mergeSha, standard, contains)) {
        result = [];
      } else {
        const target = await nextTarget(c.pr, standard, c.deps, read).catch((e) => {
          if (e instanceof StackReadError) throw e;
        });
        if (!target?.predecessor || !isSha(c.pr.mergeSha)) {
          return unsure(`Merge von Vorgänger #${n} ist nicht nachweislich in ${standard} oder einem verfügbaren Zwischenziel enthalten`);
        }
        result = await visit(target.predecessor);
        // Entscheidend ist der konkrete Kopf für den nächsten Lauf, nicht eine neuere Ref.
        const resolved = result.at(-1);
        if (!resolved || !await mergeIncluded(c.pr.mergeSha, resolved.branch, contains, resolved.sha)) {
          return unsure(`Merge von Vorgänger #${n} ist nicht nachweislich in der ermittelten Basis enthalten`);
        }
      }
    } else {
      if (c.stopped || c.pr?.state === "closed") return unsure(stoppedPredecessor(n));
      if (c.running) throw Error(`Vorgänger #${n} hat noch einen laufenden Job`);
      if (!c.pr) throw Error(`Vorgänger #${n} hat noch keinen offenen PR`);
      const parents = await chain(c.deps);
      const branch = c.pr.head;
      if (!isSha(c.sha)) throw Error(`Vorgänger #${n}: Zweig ${branch} noch nicht verfügbar`);
      if (c.pr.sha !== c.sha || c.pr.base !== (parents.at(-1)?.branch ?? standard)) {
        throw Error(`Vorgänger #${n}: PR und Stapelbasis stimmen noch nicht überein`);
      }
      result = [...parents, { n, branch, sha: c.sha, pr: c.pr.number }];
      if (result.length >= maxCards) {
        throw Error(maxCards === 3 ? "Stapel tiefer als drei Ebenen" : "Stapel tiefer als vier Karten (einschließlich dieser): wartet, bis ein Vorgänger gemergt ist");
      }
    }
    active.delete(n);
    memo.set(n, result);
    return result;
  };
  try {
    const links = await chain(deps);
    const leaf = links.at(-1);
    if (!leaf) return { branch: standard };
    const basis = { branch: leaf.branch, predecessor: leaf.n, sha: leaf.sha, openPredecessors: links.map((link) => link.n) };
    // Die ganze Kette zählt, je Karte genau der Kopf, aus dem die Basis bestimmt wurde
    const blocked = passBlocker?.();
    if (blocked) return { ...basis, awaitsPass: true, question: false, reason: `Codex-PASS fehlt. ${blocked}` };
    const missing = hasPass ? links.filter((link) => !hasPass(link.n, link.pr, link.sha)) : [];
    if (!missing.length) return basis;
    return { ...basis, awaitsPass: true, question: false,
      reason: `Codex-PASS fehlt für den aktuellen Kopf von ${missing.map((link) => `Vorgänger #${link.n} (${link.sha.slice(0, 7)})`).join(", ")}` };
  } catch (e) {
    if (e instanceof StackReadError) throw e;
    return { branch: standard, reason: (e as Error).message, question };
  }
}

export type Move = {
  child: number; pr: number; from: string; to: string; head: string; oldBase: string; targetSha: string; mergeSha: string;
  predecessor?: number;
  /** Vor dem ersten Remote-Schreibvorgang journalisiert. Unklarer Ausgang verlangt eine Bestätigung. */
  pushedSha?: string;
  journal?: string;
  /** Der angekommene Push braucht eine manuelle Integration des Zwischenziels. */
  manualIntegration?: boolean;
  /** Push erfolgreich und Ref geprüft; der offene PR meldet noch den ursprünglichen Kopf. */
  awaitingPrHead?: boolean;
};
export type PreparedPush = { sha: string; push(): Promise<void>; cleanup(): void };
type MoveIo = {
  read(): Promise<StackPr | undefined>; ref(branch: string): Promise<string>;
  save(move: Move): void; prepare(move: Move): Promise<PreparedPush>; edit(pr: number, target: string): Promise<void>;
};

/** Ein Schritt, keine Kaskade und kein Rollback. Ein nachweislich angekommener Push wird bei Wiederaufnahme nicht wiederholt. */
export async function moveStack(move: Move, io: MoveIo, mayResume = false, recheckTarget = false): Promise<string | undefined> {
  const branch = factoryBranch(move.child);
  let prepared: PreparedPush | undefined;
  const check = async (head: string, target: string, allowDone = false, afterPush = false) => {
    let pr = await io.read();
    const stale = () => afterPush && pr?.state === "open" && !pr.externalHead && pr.number === move.pr &&
      pr.head === branch && pr.base === target && pr.sha === move.head && pr.sha !== head;
    // Nur einen nachlaufenden PR-Kopf erneut lesen, keine geschlossenen oder umgehängten PRs.
    for (let attempt = 0; attempt < 2 && stale(); attempt++) {
      if (await io.ref(branch) !== head || await io.ref(move.to) !== move.targetSha) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
      pr = await io.read();
    }
    if (stale() && await io.ref(branch) === head && await io.ref(move.to) === move.targetSha) {
      throw new PrHeadPending("GitHub meldet noch den alten PR-Kopf trotz angekommenem Push");
    }
    if (!pr || pr.state !== "open") throw Error("PR nicht mehr offen");
    if (pr.number !== move.pr || pr.head !== branch || pr.sha !== head || (pr.base !== target && !(allowDone && pr.base === move.to))) {
      throw Error("PR-Zuordnung, Kopf oder Ziel hat sich geändert");
    }
    if (await io.ref(branch) !== head || await io.ref(move.to) !== move.targetSha) throw Error("Zweigstand hat sich geändert");
    return pr.base;
  };
  let planned = move;
  let writing = false;
  try {
    if (move.pushedSha) {
      if (!mayResume) throw Error("Bestätigte Fortsetzung fehlt");
      if (await check(move.pushedSha, move.from, true) === move.to) return;
      if (recheckTarget) {
        // Der neue Zielstand kann mit dem bereits gepushten Zweig kollidieren.
        // Nur prüfen, nie den dabei entstehenden Probe-Commit pushen.
        prepared = await io.prepare({ ...move, head: move.pushedSha });
        await check(move.pushedSha, move.from);
      }
    } else {
      await check(move.head, move.from);
      prepared = await io.prepare(move);
      await check(move.head, move.from);
      planned = { ...move, pushedSha: prepared.sha, journal: randomUUID() };
      io.save(planned);
      writing = true;
      if (prepared.sha !== move.head) await prepared.push();
      // PR-Metadaten können dem Push kurz nachlaufen. Ist der Stand nicht eindeutig, nicht schreiben.
      await check(prepared.sha, move.from, false, true);
    }
    if (move.from !== move.to) {
      if (move.pushedSha) {
        // Die Bestätigung gilt nur für diesen Versuch, auch wenn die nächste Rückfrage nicht gepostet werden kann.
        planned = { ...move, journal: randomUUID(), awaitingPrHead: undefined };
        io.save(planned);
      }
      writing = true;
      await io.edit(move.pr, move.to);
    }
    await check(planned.pushedSha!, move.to);
  } catch (e) {
    if (e instanceof PrHeadPending) {
      io.save({ ...planned, awaitingPrHead: true });
      throw e;
    }
    if (e instanceof StackReadError && !writing) throw e;
    return `PR #${move.pr}; Zweig ${branch}; Ausgangs-SHA ${move.head}; geplanter Zweig-SHA ${planned.pushedSha ?? move.head}; ` +
      `Ziel ${move.from} → ${move.to} (${move.targetSha}). ${(e as Error).message}` +
      (planned.journal ? ` Nachzug-ID: ${planned.journal}.` : "");
  } finally { prepared?.cleanup(); }
}
