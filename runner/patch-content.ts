import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

type Hit = { index: number; pattern: string };
type Literal = [number, string, string];

/** Positionen beziehen sich auf die geprüfte Diffansicht, auch nach dem Ausblenden alter Zeilen. */
export function contentHit(patch: string, inspect: (text: string) => string | undefined): Hit | undefined {
  const opaque = /^(?:(?:rename|copy) (?:from|to) |GIT binary patch$|Binary files |new file mode (?:120000|160000)$)/m.exec(patch);
  if (opaque) return { index: opaque.index, pattern: "UNVERIFIED_TARGET" };
  const groups: { rows: string[]; offsets: number[] }[] = [];
  let python = false, extensionless = false, group: typeof groups[number] | undefined;
  let firstLinePending = false, start = 0;
  for (const row of patch.split("\n")) {
    if (row.startsWith("diff --git ")) { python = extensionless = false; group = undefined; }
    else if (!group && row.startsWith("+++ ")) {
      const path = row.slice(4).split("\t", 1)[0].replace(/"$/, "");
      python = /\.pyi?$/i.test(path);
      extensionless = !path.split("/").at(-1)?.includes(".");
    } else if (row.startsWith("@@ ") && (python || extensionless)) {
      // Der Shebang liegt bei Änderungen weiter unten oft außerhalb des Hunks.
      // Solche endungslosen Ziele vorsorglich auf Python-Literale prüfen.
      firstLinePending = extensionless && /^@@ -\d+(?:,\d+)? \+1(?:,\d+)? @@/.test(row);
      group = { rows: [], offsets: [] };
      groups.push(group);
    } else if (group && /^[ +]/.test(row)) {
      const line = row.slice(1);
      if (firstLinePending) {
        firstLinePending = false;
        if (line.startsWith("#!")) {
          python = /(?:python|pypy)/i.test(line);
          extensionless = false;
        }
      }
      if (python || extensionless) { group.rows.push(line); group.offsets.push(start); }
    }
    start += row.length + 1;
  }
  // Nur mögliche Literalgrenzen untersuchen. Klammern, Kommentare und Zeilenfortsetzungen
  // dürfen zwischen den Operanden einer Addition liegen.
  const candidates = groups.filter(g => {
    const source = g.rows.join("\n");
    return /["'](?:[\s\\]|#[^\n]*\n)*(?:[brutf]{0,2})["']/i.test(source)
      || /["'](?:[\s\\)]|#[^\n]*\n)*\+(?:[\s\\(]|#[^\n]*\n)*(?:[brutf]{0,2})["']/i.test(source);
  });
  if (!candidates.length) return;
  const script = fileURLToPath(new URL("./python_literals.py", import.meta.url));
  const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", script], {
    input: JSON.stringify(candidates.map(g => g.rows)), env: {}, cwd: "/", encoding: "utf8",
    timeout: 3000, maxBuffer: 8_000_000, stdio: ["pipe", "pipe", "ignore"],
  });
  if (run.status !== 0) return { index: candidates[0].offsets[0], pattern: "UNVERIFIED_LITERAL" };
  const groupsFound: (Literal[] | null)[] = JSON.parse(run.stdout);
  for (const [i, literals] of groupsFound.entries()) {
    if (literals === null) return { index: candidates[i].offsets[0], pattern: "UNVERIFIED_LITERAL" };
    for (const [row, value, assignment] of literals) {
      const pattern = inspect(value) ?? inspect(assignment);
      if (pattern) return { index: candidates[i].offsets[row], pattern };
    }
  }
}
