# Pflichtchecks je Feature

Die `.factory/setup.json` bleibt die Basis und ist die einzige Datei für `install` und `preview`. Lege zusätzliche Pflichtchecks eines Features in `.factory/setup.d/<feature>.json` ab. Die Factory liest die Basis zuerst und hängt die Checks aus den direkt darunter liegenden `*.json`-Dateien in lexikografischer Dateinamenreihenfolge an. Jeder Check-Name darf nur in einer Datei vorkommen. Ein Fragment muss eine lesbare UTF-8-JSON-Datei mit einem `checks`-Objekt sein; leere Dateien, defekte Fragmente, Symlinks und `install` oder `preview` im Fragment brechen mit Dateiname ab. Bei Verwendung von Fragmenten dürfen Basis und Fragmente zusammen höchstens 4 MiB groß sein. Der gemeinsame Lader weist isolierte UTF-16-Surrogate auch in JSON-Escapes zurück und prüft Eingaben und zusammengesetztes Ergebnis mit `jq`. Ohne Fragmente gilt das bisherige Verhalten; ohne ausführbare Checks stoppt nur `factory-verify`.

Beispiel: `.factory/setup.d/rechnungen.json`

```json
{
  "checks": {
    "rechnungen-tests": "npm run test:rechnungen"
  }
}
```
