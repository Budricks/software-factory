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


def sort_expression(expr, bound):
    # Nur eine Projektion aus dem Element. Keine Vorgabewerte oder konstanten
    # Rückgaben. Textliterale dürfen ausschließlich einen Feldzugriff bezeichnen.
    if not isinstance(expr, ast.Lambda) or expr.args.defaults or expr.args.kw_defaults:
        return False
    if len(expr.args.args) != 1 or expr.args.vararg or expr.args.kwarg or expr.args.posonlyargs:
        return False
    body = list(ast.walk(expr.body))
    if not any(isinstance(n, ast.Name) and n.id == expr.args.args[0].arg for n in body):
        return False
    indices = {s.slice for s in body if isinstance(s, ast.Subscript)}
    receivers = {n.value for n in body if isinstance(n, (ast.Attribute, ast.Subscript))}
    for n in body:
        if isinstance(n, ast.Name) and n.id != expr.args.args[0].arg:
            if n not in receivers or not bound(n, n, False):
                return False
        if isinstance(n, ast.Constant):
            if n not in indices or not (type(n.value) is int or
                    isinstance(n.value, str) and n.value.isidentifier()):
                return False
        elif isinstance(n, ast.Call):
            if not isinstance(n.func, ast.Attribute) or n.keywords:
                return False
        elif not isinstance(n, (ast.Name, ast.Load, ast.Attribute, ast.Subscript,
                                ast.Tuple, ast.UnaryOp, ast.USub)):
            return False
    return True


def proven_keywords(tree):
    # Bindungen je Gültigkeitsbereich. Ein bloß ähnlich aussehendes Wort an
    # einer anderen Stelle der Datei ist kein Nachweis für einen Verweis.
    scopes = {}
    outer = {}
    bindings = {}
    unproven = set()
    def assigned(target, value):
        if isinstance(target, (ast.Tuple, ast.List)) and isinstance(value, (ast.Tuple, ast.List)):
            for child, rhs in zip(target.elts, value.elts):
                assigned(child, rhs)
        elif isinstance(value, ast.Tuple) and value.elts and all(
                isinstance(part, (ast.Attribute, ast.Call)) for part in value.elts
        ) and not any(isinstance(n, ast.Constant) and isinstance(n.value, (str, bytes))
                      for n in ast.walk(value)):
            return  # Zusammengesetzte Fallkennung aus fachlichen Laufzeitdaten.
        elif not isinstance(value, (ast.Attribute, ast.Call, ast.DictComp, ast.Dict)):
            unproven.update(n for n in ast.walk(target) if isinstance(n, ast.Name))

    def visit(node, scope):
        scopes[node] = scope
        if isinstance(node, ast.Assign):
            for target in node.targets:
                assigned(target, node.value)
        if isinstance(node, ast.AnnAssign):
            assigned(node.target, node.value)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bindings.setdefault((scope, node.name), []).append(node)
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            bindings.setdefault((scope, node.id), []).append(node)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda,
                             ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp)):
            outer[node] = scope
            scope = node
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            # Dekoratoren, Annotationen und Default-Ausdrücke werden außerhalb
            # des Funktionskörpers ausgewertet. Dort keinen Nachweis erteilen.
            args = node.args
            for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg]:
                if arg:
                    bindings.setdefault((scope, arg.arg), []).append(arg)
            defaults = list(zip(args.kwonlyargs, args.kw_defaults))
            positional = args.posonlyargs + args.args
            defaults.extend(zip(positional[len(positional)-len(args.defaults):], args.defaults))
            unproven.update(arg for arg, default in defaults if default is not None)
            body = [node.body] if isinstance(node, ast.Lambda) else node.body
            for child in body:
                visit(child, scope)
        else:
            for child in ast.iter_child_nodes(node):
                visit(child, scope)
    visit(tree, tree)

    def bound(at, value, function):
        attr = isinstance(value, ast.Attribute)
        while isinstance(value, ast.Attribute):
            value = value.value
        if not isinstance(value, ast.Name):
            return False
        scope = scopes.get(at)
        deferred = False
        while scope is not None:
            declarations = bindings.get((scope, value.id), [])
            if declarations:
                return all(d not in unproven and (
                    (isinstance(d, (ast.FunctionDef, ast.AsyncFunctionDef))
                     and (d.lineno < at.lineno or deferred))
                    or (not function or attr) and d.lineno <= at.lineno
                    and not isinstance(d, (ast.FunctionDef, ast.AsyncFunctionDef))
                ) for d in declarations)
            # Ein eigener Namensraum allein verschiebt die Auswertung nicht:
            # Klassenkörper und Listenkomprehensionen laufen sofort.
            deferred |= isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))
            scope = outer.get(scope)
            while isinstance(scope, ast.ClassDef):
                scope = outer.get(scope)
        return False

    for call in scopes:
        if not isinstance(call, ast.Call):
            continue
        f = call.func
        sorting = ((isinstance(f, ast.Name) and f.id in ("min", "max", "sorted"))
                   or (isinstance(f, ast.Attribute) and f.attr == "sort"))
        for kw in call.keywords:
            if sorting and kw.arg == "key":
                ok = sort_expression(kw.value, bound) or bound(kw, kw.value, True)
            else:
                # Nur fachliche Kennungen und Fristmerkmale. Bei Zugangs-
                # bezeichnungen oder unbekannter Bedeutung bleibt der Riegel zu.
                ok = (kw.arg in ("case_key", "fall_key") or re.fullmatch(
                    r"(?:verpasste_(?:termine|fristen)|kritisch_verpasst)", kw.arg or "")) and bound(kw, kw.value, False)
            if ok:
                yield kw.lineno - 1, kw.col_offset


def candidates(source, active):
    if source is None or len(source.encode()) > 256 * 1024 or re.search(r"\r(?!\n)", source):
        return set()
    try:
        tree = ast.parse(source)
        compile(tree, "<syntax>", "exec", dont_inherit=True)
    except (SyntaxError, ValueError, RecursionError):
        return set()
    if active:
        return set(proven_keywords(tree))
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


def inspect(rows, first, last, versions, targets, active):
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
                if active or KEY.match(row[1:].encode(), col):
                    positions.append((a if before else None, b if after else None, col, index))
            a += before
            b += after
            i += 1 + end
        if (a, b) != (sa + na, sb + nb):
            return []
    if left[a:] != right[b:] or not positions:
        return []
    prev, curr = candidates(old, active), candidates(new, active)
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
        found.extend(inspect(rows, first, last, data["files"], targets, data.get("active", False)))
    print(json.dumps(found))


if __name__ == "__main__":
    main()
