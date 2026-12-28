# Pflichtchecks je Feature

Die `.factory/setup.json` bleibt die Basis und ist die einzige Datei für `install` und `preview`. Lege zusätzliche Pflichtchecks eines Features in `.factory/setup.d/<feature>.json` ab. Die Factory liest die Basis zuerst und hängt die Checks aus den direkt darunter liegenden `*.json`-Dateien in lexikografischer Dateinamenreihenfolge an. Beim Zusammensetzen werden doppelte Check-Namen auch **innerhalb** einer Datei und wiederholte `checks`-Schlüssel in derselben Datei abgewiesen. Ein Fragment muss eine lesbare UTF-8-JSON-Datei mit einem `checks`-Objekt sein; leere Dateien, defekte Fragmente und `install` oder `preview` im Fragment brechen mit Dateiname ab. Symlinks sind für `.factory`, `.factory/setup.json`, `setup.d` und seine Einträge nicht erlaubt. Andere Einträge in `setup.d` werden abgewiesen, außer regulären Dateien mit den exakten Namen `README.md` und `.gitkeep`, die ignoriert werden. Erlaubt sind höchstens 64 Fragmente; Basis und Fragmente dürfen dann zusammen höchstens 4 MiB groß sein. Der gemeinsame Lader weist isolierte UTF-16-Surrogate auch in JSON-Escapes zurück und prüft Eingaben und zusammengesetztes Ergebnis mit `jq`.

Mit Fragmenten führt `factory-verify` die dekodierten Befehle aus, auch mehrzeilige, und hält sie unverändert in `verify.json` fest. Check-Namen und -Befehle dürfen dann für die Übergabe an Bash und `jq` keine Nullzeichen enthalten und müssen jeweils kürzer als 128 KiB (UTF-8) sein. Ohne Fragmente bleibt die bisherige Verarbeitung der Basis erhalten; ohne ausführbare Checks stoppt nur `factory-verify`. Mit und ohne Fragmente enthält der Nachweis je Check das Ausgabe-Ende (bis zu 25 Zeilen). Überschreitet es 64 KiB Rohbytes, wird es auf 64 KiB einschließlich des Hinweises `(gekürzt)` begrenzt. Angeschnittene UTF-8-Zeichen werden im JSON durch Ersatzzeichen dargestellt.

Beispiel: `.factory/setup.d/rechnungen.json`

```json
{
  "checks": {
    "rechnungen-tests": "npm run test:rechnungen"
  }
}
```
