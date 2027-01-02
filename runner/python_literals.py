"""Normalize adjacent literal tokens in new-side Python hunks. Input and output use private pipes."""
import ast
import io
import json
import sys
import tokenize


def literals(rows):
    source = "\n".join(rows) + "\n"
    group = []
    for tok in tokenize.generate_tokens(io.StringIO(source).readline):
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


try:
    json.dump([list(literals(rows)) for rows in json.load(sys.stdin)], sys.stdout)
except Exception:
    sys.exit(1)
