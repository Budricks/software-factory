"""Isolierter AST-Vergleich. Ausgabe enthält ausschließlich Positionen im Patch."""
import ast
from collections import Counter
import json
import re
import resource
import sys


def lines(source):
    # Git trennt Zeilen nur am LF. CR und fehlendes letztes LF sind Teil des Blobs.
    if source is None or source == "":
        return []
    parts = source.split("\n")
    return [s + "\n" for s in parts[:-1]] + ([parts[-1]] if parts[-1] else [])


def candidates(source):
    if source is None or len(source.encode()) > 256 * 1024 or re.search(r"\r(?!\n)", source):
        return set()
    try:
        tree = ast.parse(source)
        compile(tree, "<syntax>", "exec", dont_inherit=True)
    except (SyntaxError, ValueError, RecursionError):
        return set()
    result = set()
    for call in ast.walk(tree):
        if not isinstance(call, ast.Call):
            continue
        f = call.func
        if not ((isinstance(f, ast.Name) and f.id in ("min", "max", "sorted"))
                or (isinstance(f, ast.Attribute) and f.attr == "sort")):
            continue
        for kw in call.keywords:
            if kw.arg == "key" and isinstance(kw.value, ast.Lambda):
                result.add((kw.lineno - 1, kw.col_offset))
    return result


HUNK = re.compile(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?")
KEY = re.compile(rb"key[ \t]*=[ \t]*lambda(?=[ \t]|$)")


def inspect(rows, first, last, versions, targets):
    # Unklare Pfade, Umbenennungen und unbekannte Diff-Formate bleiben ungeklärt.
    header = re.fullmatch(r"diff --git a/(.+\.py) b/\1", rows[first])
    if not header or header[1] not in versions:
        return []
    path = header[1]
    old, new = (versions[path][key] for key in ("old", "next"))
    left, right = lines(old), lines(new)
    i = first + 1
    while i < last and rows[i].startswith(("index ", "new file mode ", "deleted file mode ", "old mode ", "new mode ")):
        i += 1
    if rows[i:i+2] != ["--- " + ("/dev/null" if old is None else "a/" + path),
                         "+++ " + ("/dev/null" if new is None else "b/" + path)]:
        return []
    i += 2
    a = b = 0
    positions = []
    while i < last:
        h = HUNK.fullmatch(rows[i])
        if not h:
            return []
        na, nb = int(h[2] or 1), int(h[4] or 1)
        sa, sb = int(h[1]) - bool(na), int(h[3]) - bool(nb)
        if not (a <= sa <= len(left) and b <= sb <= len(right)) or left[a:sa] != right[b:sb]:
            return []
        a, b = sa, sb
        i += 1
        while i < last and rows[i][:1] in (" ", "+", "-"):
            row = rows[i]
            end = i + 1 < last and rows[i+1] == r"\ No newline at end of file"
            content = row[1:] + ("" if end else "\n")
            before, after = row[0] != "+", row[0] != "-"
            if before and (a >= len(left) or left[a] != content):
                return []
            if after and (b >= len(right) or right[b] != content):
                return []
            for col, index in targets.get(i, ()):
                if KEY.match(row[1:].encode(), col):
                    positions.append((a if before else None, b if after else None, col, index))
            a += before
            b += after
            i += 1 + end
        if (a, b) != (sa + na, sb + nb):
            return []
    if left[a:] != right[b:] or not positions:
        return []
    prev, curr = candidates(old), candidates(new)
    return [idx for a, b, col, idx in positions
            if (a is None or (a, col) in prev) and (b is None or (b, col) in curr)]


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (2, 2))
    if sys.platform == "linux":
        resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    data = json.load(sys.stdin)
    rows = data["patch"].split("\n")
    if rows[-1] == "":
        rows.pop()
    targets = {}
    for t in data["targets"]:
        targets.setdefault(t["line"], []).append((t["column"], t["index"]))
    sections = [i for i, line in enumerate(rows) if line.startswith("diff --git ")]
    # Eine zitierte oder umbenannte Datei kann denselben Pfad ein zweites Mal
    # bezeichnen. Ohne eindeutige Zuordnung des gesamten Diffs nichts einordnen.
    for i in sections:
        header = rows[i]
        pair = re.fullmatch(r'diff --git a/([^"\\\t\r]+) b/\1', header)
        if (not pair or header.count(" b/") != 1
                or any(part in ("", ".", "..") for part in pair[1].split("/"))):
            print("[]")
            return
    headers = Counter(rows[i] for i in sections)
    found = []
    for first, last in zip(sections, sections[1:] + [len(rows)]):
        if headers[rows[first]] != 1:
            continue
        found.extend(inspect(rows, first, last, data["files"], targets))
    print(json.dumps(found))


if __name__ == "__main__":
    main()
