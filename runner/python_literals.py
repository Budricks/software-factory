"""Normalize adjacent literal tokens in new-side Python hunks. Input and output use private pipes."""
import ast
import io
import json
import sys
import textwrap
import tokenize


def additions(rows):
    # Nur Syntax lesen. Namen, Aufrufe und andere Operatoren werden nie ausgewertet.
    source = textwrap.dedent("\n".join(rows))
    tree = ast.parse(source)
    nodes = list(ast.walk(tree))
    constant = set()
    children = set()
    for node in reversed(nodes):
        if isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes)):
            constant.add(node)
        elif (isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add)
              and node.left in constant and node.right in constant):
            constant.add(node)
            children.update((node.left, node.right))
    lines = source.split("\n")
    for node in nodes:
        if node not in constant or node in children or not isinstance(node, ast.BinOp):
            continue
        stack, parts = [node], []
        while stack:
            part = stack.pop()
            if isinstance(part, ast.Constant):
                parts.append(part.value)
            else:
                stack.extend((part.right, part.left))
        value = parts[0][:0].join(parts)
        if isinstance(value, bytes):
            value = value.decode("latin1")
        row = node.lineno - 1
        prefix = lines[row].encode()[:node.col_offset].decode()
        yield [row, value, prefix + json.dumps(value, ensure_ascii=False)]


def literals(rows):
    source = "\n".join(rows) + "\n"
    group = []
    has_add = False
    for tok in tokenize.generate_tokens(io.StringIO(source).readline):
        if tok.type == tokenize.OP and tok.string == "+":
            has_add = True
        if tok.type == tokenize.STRING:
            group.append(tok)
            continue
        # Die öffnende Klammer kann vor dem sichtbaren Hunk liegen. Auch ein
        # vom Ausschnitt als logisch gemeldeter Zeilenumbruch trennt dann nicht.
        if tok.type in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE):
            continue
        if len(group) > 1:
            values = [ast.literal_eval(t.string) for t in group]
            combined = values[0][:0].join(values)
            if isinstance(combined, bytes):
                combined = combined.decode("latin1")
            row, column = group[0].start
            yield [row - 1, combined, rows[row - 1][:column] + json.dumps(combined, ensure_ascii=False)]
        group.clear()
        if tokenize.tok_name[tok.type].startswith(("FSTRING", "TSTRING")):
            raise ValueError("dynamic literal")

    if has_add:
        yield from additions(rows)


try:
    json.dump([list(literals(rows)) for rows in json.load(sys.stdin)], sys.stdout)
except Exception:
    sys.exit(1)
