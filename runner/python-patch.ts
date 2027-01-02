// Der zweite Diff kommt aus demselben gesperrten Checkout, mit mehr Kontext als
// der gesamte zulässige Patch groß sein kann. Er dient ausschließlich dem AST.
export type PythonFiles = ReadonlyMap<string, { old: string | null; next: string | null }>;
const header = /^diff --git a\/([\w./-]+\.py) b\/\1$/;

export function pythonPaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const row of patch.split("\n")) {
    const path = header.exec(row)?.[1];
    if (path && path.length <= 300 && path.split("/").every(p => p && p !== "." && p !== ".." && p !== ".git")) paths.add(path);
  }
  return paths.size <= 100 ? [...paths] : [];
}

export function completePythonFiles(fullDiff: string): PythonFiles {
  const files = new Map<string, { old: string | null; next: string | null }>();
  const seen = new Set<string>();
  for (const section of fullDiff.split(/^(?=diff --git )/m)) {
    const rows = section.trimEnd() === "" ? [] : section.split("\n");
    const path = header.exec(rows[0] ?? "")?.[1];
    if (!path) continue;
    if (seen.has(path)) { files.delete(path); continue; }
    seen.add(path);
    const h = rows.findIndex(row => row.startsWith("@@ "));
    if (h < 3) continue;
    const meta = rows.slice(1, h - 2);
    if (!meta.every(row => /^(?:(?:new file|deleted file|old|new) mode 100(?:644|755)|index [0-9a-f]+\.\.[0-9a-f]+(?: 100(?:644|755))?)$/.test(row))) continue;
    const created = rows[h - 2] === "--- /dev/null", deleted = rows[h - 1] === "+++ /dev/null";
    if ((!created && rows[h - 2] !== "--- a/" + path) || (!deleted && rows[h - 1] !== "+++ b/" + path)) continue;
    const counts = /^@@ -([01])(?:,(\d+))? \+([01])(?:,(\d+))? @@(?: |$)/.exec(rows[h]);
    if (!counts) continue;
    const old: string[] = [], next: string[] = [];
    let i = h + 1;
    for (; i < rows.length && /^[+ -]/.test(rows[i]); i++) {
      const row = rows[i];
      const missingLF = rows[i + 1] === "\\ No newline at end of file";
      const line = row.slice(1) + (missingLF ? "" : "\n");
      if (row[0] !== "+") old.push(line);
      if (row[0] !== "-") next.push(line);
      if (missingLF) i++;
    }
    if ((i !== rows.length && !(i === rows.length - 1 && rows[i] === "")) ||
        old.length !== Number(counts[2] ?? 1) || next.length !== Number(counts[4] ?? 1)) continue;
    files.set(path, { old: created ? null : old.join(""), next: deleted ? null : next.join("") });
  }
  return files;
}
