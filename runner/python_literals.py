"""Normalize adjacent literal tokens in new-side Python hunks. Input and output use private pipes."""
import ast
import io
import json
import re
import sys
import resource
import tokenize


def normalized(rows, group):
    parts = [ast.literal_eval(tok.string) for tok in group]
    value = parts[0][:0].join(parts)
    if isinstance(value, bytes):
        value = value.decode("latin1")
    row, column = group[0].start
    return [row - 1, value, rows[row - 1][:column] + json.dumps(value, ensure_ascii=False)]


def additions(rows, tokens):
    # Bei reinen Additionen trennt zwei Literale nur „) … + ( …“ oder
    # implizite Nachbarschaft. Dadurch reicht der Ausschnitt auch mitten in
    # einem else-Block; Namen und sonstige Ausdrücke werden nie ausgeführt.
    group, operators = [], []
    has_add = False
    for tok in tokens:
        if tok.type in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE,
                        tokenize.INDENT, tokenize.DEDENT):
            continue
        if tok.type == tokenize.OP and tok.string in ("(", ")", "+"):
            operators.append(tok.string)
            continue
        if tok.type == tokenize.STRING and group:
            bridge = "".join(operators)
            if not bridge or re.fullmatch(r"\)*\+\(*", bridge):
                has_add |= bool(bridge)
                group.append(tok)
                operators.clear()
                continue
        if has_add:
            yield normalized(rows, group)
        has_add = False
        operators.clear()
        group = [tok] if tok.type == tokenize.STRING else []


def literals(rows):
    source = "\n".join(rows) + "\n"
    group = []
    tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
    for tok in tokens:
        if tok.type == tokenize.STRING:
            group.append(tok)
            continue
        # Die öffnende Klammer kann vor dem sichtbaren Hunk liegen. Auch ein
        # vom Ausschnitt als logisch gemeldeter Zeilenumbruch trennt dann nicht.
        if tok.type in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE):
            continue
        if len(group) > 1:
            yield normalized(rows, group)
        group.clear()
        if tokenize.tok_name[tok.type].startswith(("FSTRING", "TSTRING")):
            raise ValueError("dynamic literal")

    yield from additions(rows, tokens)


def inspect_hunk(rows):
    try:
        return list(literals(rows))
    except (SyntaxError, tokenize.TokenError, ValueError, TypeError):
        return None


try:
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if sys.platform == "linux":
        resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
    json.dump([inspect_hunk(rows) for rows in json.load(sys.stdin)], sys.stdout)
except Exception:
    sys.exit(1)
