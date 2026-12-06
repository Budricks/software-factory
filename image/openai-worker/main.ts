#!/usr/bin/env node
// Eigenständiger Einstieg des OpenAI-Arbeiters.
//
//   node image/openai-worker/main.ts --model <m> --prompt-file /work/prompt.md [--instructions-file <f>] \
//     --work-dir /work/repo --result-file /work/openai-result.json --log-file /work/openai.jsonl [--base-url <url>] \
//     [--max-steps N] [--max-duration-s S] [--tool-timeout-s S] [--max-tool-output ZEICHEN] [--max-tokens N] \
//     [--max-retries N] [--request-timeout-s S] [--tool-wrapper '<JSON-Array>'] [--file-user <nutzer>] [--pass-env NAME ...] \
//     --key-stdin   < schlüssel
//
// Der Schlüssel kommt ausschließlich über stdin (erste Zeile), nie über Argumente oder die Umgebung (#9).
// Als root (im Job) sind --tool-wrapper (Befehle als Werkzeugnutzer) und --file-user (Dateizugriffe per seteuid als
// Werkzeugnutzer) Pflicht: Nur dieser Prozess behält root und damit als einziger den Schlüssel.
// Exit-Codes: 0 = erfolgreich, 1 = Lauf mit Fehler/Grenze beendet (Ergebnisdatei geschrieben, auch bei fehlendem Schlüssel),
// 2 = Aufruf-/Startfehler.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildToolEnv } from "./exec.ts";
import { DEFAULT_LIMITS, resolveBaseUrl, runWorker } from "./worker.ts";
import { loopbackOrigin, MODEL_ALIAS } from "../selfhosted/profile.ts";

import { startJobApi } from "../selfhosted/job-api.ts";

function die(msg: string): never {
  process.stderr.write(`openai-worker: ${msg}\n`);
  process.exit(2);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const num = (v: string | undefined, name: string, fallback: number, factor = 1): number => {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) die(`--${name} muss eine positive Zahl sein`);
  return n * factor;
};

async function main() {
  let values: Record<string, any>;
  try {
    ({ values } = parseArgs({
      options: {
        "model": { type: "string" }, "prompt-file": { type: "string" }, "instructions-file": { type: "string" },
        "work-dir": { type: "string" }, "base-url": { type: "string" }, "vllm-simulation": { type: "boolean" },
        "result-file": { type: "string" }, "log-file": { type: "string" },
        "max-steps": { type: "string" }, "max-duration-s": { type: "string" }, "tool-timeout-s": { type: "string" },
        "max-tool-output": { type: "string" }, "max-tokens": { type: "string" },
        "max-retries": { type: "string" }, "request-timeout-s": { type: "string" },
        "tool-wrapper": { type: "string" }, "file-user": { type: "string" }, "pass-env": { type: "string", multiple: true },
        "key-stdin": { type: "boolean" },
      },
      strict: true,
    }));
  } catch (e) { die((e as Error).message); }

  if (!values["key-stdin"]) die("Schlüssel nur über stdin: --key-stdin angeben (Umgebungsvariablen werden bewusst nicht gelesen)");
  if (!values.model) die("--model fehlt");
  if (!values["prompt-file"]) die("--prompt-file fehlt");
  // Keine Vorgabepfade unter /work: der Aufrufer (Entrypoint, Tests) nennt alle Schreibziele ausdrücklich.
  for (const o of ["work-dir", "result-file", "log-file"]) if (!values[o]) die(`--${o} fehlt`);

  const chat = values["vllm-simulation"] === true;
  let baseUrl: string;
  try { baseUrl = chat ? loopbackOrigin(values["base-url"]) : resolveBaseUrl(values["base-url"]); } catch (e) { die((e as Error).message); }
  if (chat && values.model !== MODEL_ALIAS) die("Selfhosting-Modell nicht freigegeben");

  const probeMode = chat && process.env.OPENAI_WORKER_TEST_MODE === "1";
  const inputKey = !chat || probeMode ? (await readStdin()).split(/\r?\n/)[0].trim() : "";
  const apiKey = chat ? inputKey || randomUUID() : inputKey;
  // Leerer Schlüssel: runWorker schreibt eine Ergebnisdatei (errorKind access) ohne API-Aufruf, damit der Runner eine klare Meldung hat
  delete process.env.OPENAI_API_KEY; // falls doch vorhanden: nicht weiterreichen

  let wrapperPrefix: string[] = [];
  if (values["tool-wrapper"]) {
    try { wrapperPrefix = JSON.parse(values["tool-wrapper"]); } catch { die("--tool-wrapper muss ein JSON-Array sein"); }
    if (!Array.isArray(wrapperPrefix) || !wrapperPrefix.every((x) => typeof x === "string")) die("--tool-wrapper muss ein JSON-Array aus Texten sein");
  }

  const isRoot = process.getuid?.() === 0;
  if (isRoot && (!values["file-user"] || wrapperPrefix.length === 0)) {
    die("als root nur mit --tool-wrapper und --file-user (Werkzeuge dürfen nicht als root laufen)");
  }
  let asUser: (<T>(fn: () => T) => T) | undefined;
  if (values["file-user"]) {
    const u: string = values["file-user"];
    // Effektive IDs nur für die Dauer eines Dateizugriffs wechseln; reale/gespeicherte UID bleibt 0 (zurück ohne Capability).
    asUser = <T>(fn: () => T): T => {
      process.setegid!(u);
      process.seteuid!(u);
      try { return fn(); } finally { process.seteuid!(0); process.setegid!(0); }
    };
    try { asUser(() => undefined); } catch (e) { die(`--file-user ${u}: Wechsel nicht möglich (${(e as Error).message})`); }
  }

  const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch (e) { die(`${f} nicht lesbar: ${(e as NodeJS.ErrnoException).code}`); } };

  let closeApi: (() => Promise<void>) | undefined;
  if (chat) {
    let command = 'git branch --show-current';
    if (probeMode) command += ` &&
      test -z "$RUNPOD_API_KEY$SELFHOSTED_MODEL_KEY$OPENAI_API_KEY" &&
      test -z "$(cat)" && echo marker-getrennt`;
    // Der PID ist öffentlich, der Wegwerfmarker nicht. Der Test verlangt echte Kernel-Zugriffsverweigerung.
    if (probeMode && isRoot) command += ` &&
      test "$(id -un)" = pwuser && test "$(stat -c %u /proc/${process.pid})" = 0 &&
      for f in mem environ fd/0; do
        if ( : <"/proc/${process.pid}/$f" ) 2>/dev/null; then exit 1; fi
      done && echo uid-grenze-ok`;
    closeApi = await startJobApi(baseUrl, apiKey, process.env.PHASE ?? 'build', command);
  }
  const result = await Promise.resolve().then(() => runWorker({
    baseUrl, apiKey, model: values.model, ...(chat ? { protocol: 'vllm' as const } : {}),
    prompt: read(values["prompt-file"]),
    instructions: values["instructions-file"] ? read(values["instructions-file"]) : "",
    workDir: values["work-dir"],
    resultFile: values["result-file"],
    logFile: values["log-file"],
    wrapperPrefix, asUser,
    toolEnv: buildToolEnv(process.env, values["pass-env"] ?? []),
    limits: {
      maxSteps: num(values["max-steps"], "max-steps", DEFAULT_LIMITS.maxSteps),
      maxDurationMs: num(values["max-duration-s"], "max-duration-s", DEFAULT_LIMITS.maxDurationMs, 1000),
      toolTimeoutMs: num(values["tool-timeout-s"], "tool-timeout-s", DEFAULT_LIMITS.toolTimeoutMs, 1000),
      maxToolOutputChars: num(values["max-tool-output"], "max-tool-output", DEFAULT_LIMITS.maxToolOutputChars),
      maxTotalTokens: num(values["max-tokens"], "max-tokens", DEFAULT_LIMITS.maxTotalTokens),
      maxRetries: values["max-retries"] === "0" ? 0 : num(values["max-retries"], "max-retries", DEFAULT_LIMITS.maxRetries),
      requestTimeoutMs: num(values["request-timeout-s"], "request-timeout-s", DEFAULT_LIMITS.requestTimeoutMs, 1000),
    },
  })).finally(() => closeApi?.());
  process.stdout.write(`openai-worker: ${result.isError ? `Fehler (${result.errorKind})` : "fertig"} nach ${result.turns} Schritten\n`);
  process.exit(result.isError ? 1 : 0);
}

main().catch((e) => die(`unerwarteter Fehler: ${(e as Error)?.message ?? e}`));
