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


def projection(expr, arg):
    # Positivliste: nur das Element, seine Attribute und Tupel daraus.
    # Insbesondere ist auch ein Index ein Wert. Keine Aufrufe auswerten.
    if isinstance(expr, ast.Tuple):
        return bool(expr.elts) and all(projection(x, arg) for x in expr.elts)
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.USub):
        return projection(expr.operand, arg)
    while isinstance(expr, ast.Attribute):
        expr = expr.value
    return isinstance(expr, ast.Name) and expr.id == arg


def sort_expression(expr):
    if isinstance(expr, ast.Lambda):
        body = expr.body
    elif (isinstance(expr, ast.FunctionDef) and not expr.decorator_list
          and len(expr.body) == 1 and isinstance(expr.body[0], ast.Return)):
        body = expr.body[0].value
    else:
        return False
    args = expr.args
    return (len(args.args) == 1 and not args.defaults and not args.kwonlyargs
            and not args.vararg and not args.kwarg and not args.posonlyargs
            and not any(isinstance(n, ast.Constant) for n in ast.walk(expr))
            and projection(body, args.args[0].arg))


def sort_references(tree, scopes, resolve):
    """Nur Sichtung. Ein Funktionsverweis belegt keine Literalfreiheit."""
    # Auch eine lokale Definition in einer Schleife muss vor dem Aufruf
    # im selben Anweisungsblock stehen. Keine Bindung aus einem anderen Zweig.
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}

    def precedes(decl, call):
        if decl.end_lineno >= call.lineno:
            return False
        parent = parents[decl]
        while call in parents and parents[call] is not parent:
            call = parents[call]
        return any(isinstance(block, list) and decl in block and call in block
                   for _, block in ast.iter_fields(parent))

    for call, scope in scopes.items():
        if not isinstance(call, ast.Call) or not call.keywords:
            continue
        f = call.func
        if isinstance(f, ast.Name) and f.id in ("min", "max", "sorted"):
            if resolve(scope, f.id)[1] is not None:
                continue
        elif not (isinstance(f, ast.Attribute) and f.attr == "sort"):
            continue
        for kw in call.keywords:
            if kw.arg != "key":
                continue
            if isinstance(kw.value, ast.Lambda):
                yield kw.lineno - 1, kw.col_offset
            elif isinstance(kw.value, ast.Name):
                decl, _ = resolve(scope, kw.value.id)
                if (isinstance(decl, ast.FunctionDef) and not decl.decorator_list
                        and precedes(decl, call)):
                    yield kw.lineno - 1, kw.col_offset


def keyword_positions(tree, active):
    # Nur eindeutige Bindungen im selben Block. Jede weitere Schreibstelle
    # (auch Schleifen, Entpacken und Attributänderungen) entzieht den Beleg.
    bindings = {}
    scopes = {}
    outer = {}
    assignments = {}
    invalid = set()
    # Ein Zuweisungsausdruck kann aus einer Komprehension heraus binden.
    uncertain = {n.target.id for n in ast.walk(tree) if isinstance(n, ast.NamedExpr)}
    # Wird eine Funktion in derselben Datei verwendet oder weitergereicht,
    # wären die Herkunft aller Aufrufargumente und Aliase zu beweisen.
    referenced = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
    referenced.update(n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute))
    direct = set(tree.body)

    def bind(scope, name, node):
        bindings.setdefault((scope, name), []).append(node)

    def visit(node, scope):
        scopes[node] = scope
        if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            bind(scope, node.id, node)
        if isinstance(node, (ast.Attribute, ast.Subscript)) and not isinstance(node.ctx, ast.Load):
            invalid.update((scope, n.id) for n in ast.walk(node) if isinstance(n, ast.Name))
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            if node in direct:
                assignments[node.targets[0]] = node.value
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            invalid.update((scope, a.asname or a.name.split(".")[0]) for a in node.names)
        if isinstance(node, (ast.Global, ast.Nonlocal)):
            uncertain.update(node.names)
        if isinstance(node, ast.ExceptHandler) and node.name:
            invalid.add((scope, node.name))
        if type(node).__name__ in ("MatchAs", "MatchStar", "MatchMapping"):
            invalid.add((scope, getattr(node, "name", None) or getattr(node, "rest", None)))
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bind(scope, node.name, node)
        # Vorgaben und Dekoratoren werden außerhalb der Funktion ausgewertet.
        # Die Sichtung darf sie zuordnen, der aktive Filter nimmt sie nie aus.
        if not active and isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            visit(node.args, scope)
            for expr in getattr(node, "decorator_list", ()):
                visit(expr, scope)
            if getattr(node, "returns", None):
                visit(node.returns, scope)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            outer[node] = outer[scope] if isinstance(scope, ast.ClassDef) else scope
            direct.update(node.body)
            args = node.args
            positional = args.posonlyargs + args.args
            required = len(positional) - len(args.defaults)
            for i, arg in enumerate(positional):
                # Der Empfänger kann bereits gespeicherte Werte tragen. Bei
                # Spezialmethoden sind auch die übrigen Argumente implizit.
                implicit = isinstance(scope, ast.ClassDef) and (
                    i == 0 or node.name.startswith("__") and node.name.endswith("__"))
                bind(node, arg.arg, arg if i < required and not implicit else None)
            for arg in [*args.kwonlyargs, args.vararg, args.kwarg]:
                if arg:
                    bind(node, arg.arg, None)
            for child in node.body:
                visit(child, node)
        elif isinstance(node, ast.ClassDef):
            outer[node] = scope
            for child in node.body:
                if not active or isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    visit(child, node)
        elif isinstance(node, (ast.Lambda, ast.ListComp, ast.DictComp,
                               ast.SetComp, ast.GeneratorExp)):
            # Eigene Bindungen nur für die Sichtung erfassen. Im aktiven
            # Filter bleiben Aufrufe in diesen Ausdrücken unbelegt.
            if active:
                return
            outer[node] = outer[scope] if isinstance(scope, ast.ClassDef) else scope
            if isinstance(node, ast.Lambda):
                for arg in ast.iter_child_nodes(node.args):
                    if isinstance(arg, ast.arg):
                        bind(node, arg.arg, None)
                visit(node.body, node)
            else:
                # Nur die erste Iterationsquelle liegt im äußeren Bereich.
                for i, gen in enumerate(node.generators):
                    visit(gen.iter, scope if i == 0 else node)
                    visit(gen.target, node)
                    for cond in gen.ifs:
                        visit(cond, node)
                for child in ast.iter_child_nodes(node):
                    if not isinstance(child, ast.comprehension):
                        visit(child, node)
        else:
            for child in ast.iter_child_nodes(node):
                visit(child, scope)

    visit(tree, tree)

    def resolve(scope, name):
        while scope is not None:
            if name in uncertain or (scope, name) in invalid or (scope, "*") in invalid:
                return None, scope
            decls = bindings.get((scope, name))
            if decls:
                return (decls[0] if len(decls) == 1 else None), scope
            scope = outer.get(scope)
        return None, None

    if not active:
        yield from sort_references(tree, scopes, resolve)
        return

    # Jede weitere Verwendung kann die Referenz weitergeben oder verändern,
    # auch in verschachtelten Funktionen, Komprehensionen und über Mutatoren.
    uses = {}

    def names(root):
        return Counter(n.id for n in ast.walk(root) if isinstance(n, ast.Name)
                       and isinstance(n.ctx, ast.Load))

    def exclusive(scope, name, count=1):
        if scope not in uses:
            uses[scope] = names(scope)
        return uses[scope][name] == count

    def parameter(expr, scope, allowed=None):
        while isinstance(expr, ast.Attribute):
            expr = expr.value
        if not isinstance(expr, ast.Name):
            return False
        decl, owner = resolve(scope, expr.id)
        return (owner is scope and isinstance(decl, ast.arg)
                and scope.name not in referenced and not scope.decorator_list
                and exclusive(scope, expr.id, 1 if allowed is None else allowed[expr.id]))

    def reference(expr, scope):
        if parameter(expr, scope):
            return True
        if not isinstance(expr, ast.Name):
            return False
        decl, owner = resolve(scope, expr.id)
        rhs = assignments.get(decl)
        if owner is not scope or rhs is None or rhs.end_lineno >= expr.lineno:
            return False
        parts = rhs.elts if isinstance(rhs, ast.Tuple) else [rhs]
        allowed = names(rhs)
        return (bool(parts) and exclusive(scope, expr.id)
                and all(isinstance(x, ast.Attribute) and parameter(x, scope, allowed) for x in parts))

    for call, scope in scopes.items():
        if not isinstance(call, ast.Call) or len(call.keywords) != 1:
            continue
        if any(isinstance(n, ast.Constant) for n in ast.walk(call)):
            continue
        f = call.func
        kw = call.keywords[0]
        value = kw.value
        if kw.arg == "key":
            if isinstance(f, ast.Name) and f.id in ("min", "max", "sorted"):
                if (resolve(scope, f.id)[1] is not None or len(call.args) != 1
                        or not parameter(call.args[0], scope)):
                    continue
            elif not (isinstance(f, ast.Attribute) and f.attr == "sort"
                      and not call.args and parameter(f.value, scope)):
                continue
            if isinstance(value, ast.Name):
                decl, _ = resolve(scope, value.id)
                ok = (isinstance(decl, ast.FunctionDef) and decl in direct
                      and decl.end_lineno < call.lineno and sort_expression(decl))
            elif isinstance(value, ast.Attribute):
                ok = parameter(value, scope)
            else:
                ok = sort_expression(value)
        else:
            ok = (isinstance(f, ast.Name) and not call.args
                  and kw.arg in ("case_key", "fall_key", "verpasste_termine",
                                 "verpasste_fristen", "kritisch_verpasst")
                  and reference(value, scope))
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
    return set(keyword_positions(tree, active))


HUNK = re.compile(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?")
KEY = re.compile(rb"key[ \t]*=")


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
