# Qwen/vLLM und Runpod – nur Simulation (#26)

## Kostenloser Trockenlauf

```bash
node --experimental-strip-types scripts/runpod-dry-run.ts > runpod-trockenlauf.json
node --experimental-strip-types scripts/runpod-dry-run.ts --test-error
node --experimental-strip-types scripts/runpod-dry-run.ts --hang
```

Bash und Node ≥ 22.6 genügen. Der erste Aufruf soll Exit 0 liefern, die beiden Fehlerpfade Exit 1 **mit** `state.stage: "stopped"` und gesichertem Ergebnis, nicht mit einem laufenden simulierten Pod. Der Hänger springt auf der Simulationsuhr ins Sicherungsfenster und benutzt einen echten lokalen HTTP-Timeout. Der Nachbau arbeitet in einem privaten temporären Verzeichnis, startet genau einen Listener auf einem freien Loopback-Port und führt nur vorgegebene Datei- und Testwerkzeuge aus. Er räumt seine eigenen temporären Dateien danach auf; das JSON auf stdout enthält die Sicherung und den bestätigten Stopp. Kein Docker nötig, keine GPU, kein Download und kein GitHub-, Runpod- oder Modellzugang. Loopback funktioniert auch im Linux-Container mit `--network none`.

## Explizite Factory-Auswahl

Für einen neuen Auftrag, von einer berechtigten Person, vor dem ersten Lauf:

```text
factory-provider: selfhosted
factory-model: qwen3.6-27b-fp8
```

Die administrative Config muss `selfhosted.endpoint` ausdrücklich auf die genaue Origin `http://127.0.0.1:<port>` setzen. Anbieter, Modell und Origin bleiben für alle Phasen des Auftrags fest; eine nachträgliche Config-Abweichung sperrt den Lauf. Kein DNS-Name, Pfad, Redirect, Remote-Endpoint oder Ersatzanbieter. Die ausgelieferte Beispiel-Config hat keine Origin und keine Cloud-, Endpoint- oder Volume-ID. Damit startet sie keinen Selfhosting-Auftrag. Ohne explizite Auswahl bleiben Claude/OpenAI unverändert. `factory-improve` ist ein separater Claude-Pfad und nutzt den Adapter nicht.

`selfhosted` verwendet die normalen Factory-Phasen und Prüftore für werkzeugbasierte Läufe, einschließlich schreibgeschützter Szenarien bei der unabhängigen Abnahme. Der Entrypoint verwendet im Job ausschließlich einen **öffentlichen Simulationsmarker** (keinen echten Schlüssel) und erwartet einen lokalen Chat-Nachbau im **Netzwerk-Namespace des Jobs**. Ein lokaler Listener auf dem Docker-Host ist nicht der Loopback des Job-Containers. Das unveränderte Standard-Job-Image startet keinen Listener und enthält keine Modellgewichte. Der eigenständige Trockenlauf oben stellt seinen Nachbau selbst bereit; er übernimmt keine GitHub-Aufträge. Für Entrypoint-Integrationstests wird der Job in derselben lokalen Umgebung wie der Nachbau ausgeführt und `gh` durch ein lokales Testskript ersetzt. Kein automatischer Start des echten vLLM-Images und keine Kopplung des Simulators an den Produktions-Scheduler.

Der Adapter spricht nicht-streamende vLLM Chat Completions: `messages`, verschachtelte Function-Definitionen, `tool_choice: auto`, Assistant-Tool-Calls und einzelne `tool`-Nachrichten mit `tool_call_id`. Er validiert die Antwort vor Ausführung, meldet ungültige JSON-Werkzeugargumente als Werkzeugfehler und hält Reasoning getrennt (nicht im Werkzeugverlauf/Log). Eine Queue- oder Job-Erfolgsmeldung wird nicht durch den Modelltext ersetzt. Echte Qwen-Qualität, Templates und Tool-Reliabilität bleiben live zu prüfen.

## Lebenszyklus und Kosten

- `starting` → nach vollständiger Snapshot-Prüfung `ready` → Job, Requests und Tests mit separaten Aktivitäts-IDs → `draining` → `saved` → `stopping` → `stopped` erst nach simulierter Bestätigung. Leere Queue genügt nicht. Fremde Pod-IDs und jede Volume-Löschung werden abgelehnt. Das lokale Journal bindet eine Ausführung an genau eine simulierte Pod-ID; konkurrierende Controller im **selben** Journal bekommen dieselbe ID, auch nach Neustart. Aktivität wird erst nach beobachtetem Ende freigegeben – ein Neustart löscht keine Einträge.
- Die Grenze von vier Stunden beginnt beim Start, nicht bei Bereitschaft. Fünf Minuten vorher nimmt der Controller keine neue Aktivität an, setzt beim Tick die Abbruchanforderung und ermöglicht nach Beendigung die Sicherung. Der Trockenlauf zeigt den kontrollierten Abbruch eines HTTP-Hängers und einen fehlgeschlagenen Test. Ein noch aktiver Request/Test verhindert die Stop-Bestätigung auch an der Frist. Die Fristüberschreitung wird beim Tick bzw. bei verspäteter Bestätigung ausgewiesen. Der Simulator läuft **nicht** als autonomer Watchdog. Ein unabhängiger Stop-Pfad mit überprüfter Quittung auch bei Controller-, Netzwerk- oder Jobausfall wäre Voraussetzung für eine belastbare Betriebsgrenze; es gibt hier **keine garantierte Kostensperre**.
- Der Bericht trennt simulierte GPU-Zeit bis zur Bestätigung, lokale Snapshot-Lesebytes und gemeldete Test-Tokens. Unbekannte reale Nutzungs- und Preiswerte sind `null`. Es gibt keine geschätzte Modellgebühr und keinen zweiten GPU-Worker oder kostenpflichtigen Zusatzserver.

## Snapshot, Image und offene Live-Grenzen

- Modell: [`Qwen/Qwen3.6-27B-FP8`](https://huggingface.co/Qwen/Qwen3.6-27B-FP8), Revision `a56219b8202864dc6d3e565be5ff1eea01f54cb4`. Das [offizielle Dateiinventar dieser Revision](https://huggingface.co/api/models/Qwen/Qwen3.6-27B-FP8/tree/a56219b8202864dc6d3e565be5ff1eea01f54cb4?recursive=true) liefert 80 Dateien (30.890.034.217 Bytes); daraus stammt `image/selfhosted/snapshot-manifest.json` mit Git-Blob-Prüfsummen bzw. LFS-SHA256. Die Simulation prüft dasselbe Verfahren mit kleinen Fixture-Dateien. Ohne vollständige Prüfsummenprüfung keine Bereitschaft; kein Nachladen. Der Plan muss später einen unveränderten, nur lesbaren Snapshot auf dem Global Volume (bis 100 GB) verwenden. Es gibt **keine** Locks, Renames, Schreibzugriffe oder Unix-Rechte-Annahmen auf dem Global Volume. Hardlinks und `fsync` betreffen nur das Controller-Journal auf einer privaten lokalen Disk. Für Live-Serving muss der Betreiber Mount und unveränderlichen Snapshot bis zum Ende des Servers absichern. Vollständiges Hashen liest alle Bytes und kann Startdauer und Speicherzugriffe erhöhen.
- Das [Docker-Hub-Tag](https://hub.docker.com/v2/repositories/vllm/vllm-openai/tags/v0.19.0) meldet Index `sha256:d9a5c1c1614c959fde8d2a4d68449db184572528a6055afdd0caf1e66fb51504`, `linux/amd64` `sha256:7a0f0fdd2771464b6976625c2b2d5dd46f566aa00fbc53eceab86ef50883da90`. vLLM und Python kommen aus dem Image. Der Plan setzt `HF_HOME`, Hub-, Compiler- und vLLM-Caches sowie `TMPDIR` auf die lokale Containerdisk, mit Offline-Flags. Vorläufig 50 GB lokale Disk; keine Platz- oder Startzeitgarantie.
- Gegen die offiziellen v0.19.0-Quellen geprüft: [Chat-Protokoll](https://github.com/vllm-project/vllm/blob/v0.19.0/vllm/entrypoints/openai/chat_completion/protocol.py), [Chat-Serving](https://github.com/vllm-project/vllm/blob/v0.19.0/vllm/entrypoints/openai/chat_completion/serving.py), [Engine-Flags](https://github.com/vllm-project/vllm/blob/v0.19.0/vllm/engine/arg_utils.py) und [Tool-Parser](https://github.com/vllm-project/vllm/blob/v0.19.0/vllm/tool_parsers/__init__.py). Der Modellpfad ist das Positionsargument, `--served-model-name` der Alias; die Optionen sind `--language-model-only`, `--reasoning-parser qwen3`, `--enable-auto-tool-choice --tool-call-parser qwen3_coder`. Quellen- und Metadatenprüfung, **kein** Image-Pull und kein Ausführen auf GPU.
- Rechnerisch: 3.082.220.272 BF16- und 24.699.207.680 FP8-Parameter entsprechen rund 28,744 GiB Tensor-Speicher. Für 16 Full-Attention-Layer, 4 KV-Heads, Head-Dimension 256, BF16-KV: `2 × 16 × 4 × 256 × 2 = 65.536` Byte/Token, also 2/4/8 GiB für 32K/64K/128K. Hinzu kommen lineare Attention-Zustände, Aktivierungen, CUDA-Graphen, Arbeitsbereiche, Fragmentierung und Implementierungsreserven; kein pauschaler Vision-Abzug. Das ist kein VRAM-Nachweis, insbesondere keine 128K-Garantie auf 48 GB. Der Nachbau-Plan nennt 32.768 als expliziten Ausgangskontext. Echte Eignung ist mit 131.072, 65.536 und 32.768 separat zu prüfen, jede Reduktion offen auszuweisen. Treiber, Hardware/FP8, lokale Disk und Global-Volume-Durchsatz sind ungeprüft.

## Spätere Freigabe (nicht Teil des Baus)

1. Thomas bestätigt Region/GPU, Laufdauer und Budget sowie den unabhängigen Abschaltweg; Gültigkeit der [Global-Volume-Bedingungen](https://docs.runpod.io/storage/globalvolume/overview) und Mountisolation erneut prüfen.
2. Eine gesonderte Implementierung und Freigabe muss den Echtbetrieb freischalten – Config-Änderungen an diesem Stand genügen nicht. Verwaltungszugang **nur** im Controller; Modellzugang **nur** im API-Prozess, getrennt eingegeben durch Thomas, kein Geheimnis in Repo, Prompts, Logs oder Werkzeugumgebung. Für Fernzugriff authentifiziertes TLS mit geprüfter Identität, Ziel-Allowlist und gesperrten Weiterleitungen. Das heutige HTTP ist ausschließlich Loopback.
3. Auf genau einem GPU-Worker Snapshot/Cache-Trennung, Treiber/FP8, explizite Kontextgrenzen, echte Werkzeugrunden, Beendigung von Requests/Tests, Sicherung und unabhängige Stop-Bestätigung verifizieren. Erst danach separat über Produktivbetrieb entscheiden.
