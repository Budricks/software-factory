// Sperren für Codex (#171): freigegebene Version, Berechtigungsprofil und Argumente. Belege je Option: docs/codex-pruefstation.md.
// Die Angaben stehen fest im Code. Weder Config noch PR können sie lockern.

/**
 * Einzige freigegebene Codex-Version. Bewusst kein Config-Feld: Die Wirkung der Sperren hängt an der Version, ein Wechsel braucht
 * deshalb eine neue Prüfung der Optionen und eine Codeänderung.
 */
export const CODEX_VERSION = "0.180.0";

import { isModelName } from "./extra.ts";

const PROFILE = "factory-review";
/** Umgebung der Programme im Zielkonto; mehr als diese Werte plus HOME und Kontoname bekommt Codex nicht. */
export const SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
export const SAFE_LANG = "en_US.UTF-8";

const config = (values: string[]) => values.flatMap((v) => ["-c", v]);

// `:minimal` öffnet unter macOS die Temp-Ordner samt Schreibrecht, deshalb sind sie ausdrücklich gesperrt
const profile = (build: boolean) => build ? "factory-build" : PROFILE;
const lock = (build: boolean) => config([
  `permissions.${profile(build)}.filesystem={":root"="deny",":minimal"="read",":tmpdir"="deny",":slash_tmp"="deny","/private/tmp"="deny","/private/var/tmp"="deny","/Library/Developer/CommandLineTools"="read",":workspace_roots"={"."=${build ? '"write",".git"="read"' : '"read"'}}}`,
  `permissions.${profile(build)}.network={enabled=false}`,
  `shell_environment_policy={inherit="none",ignore_default_excludes=false,set={PATH="${SAFE_PATH}",LANG="${SAFE_LANG}"}}`,
]);
/** Anmeldung als Datei, nie über den Schlüsselbund: Prüfung der Anmeldung und Lauf müssen dieselbe Quelle nutzen. */
export const LOGIN_STORE = config(['cli_auth_credentials_store="file"']);

/**
 * Argumente für `codex`: Prompt per stdin (`-`), JSON-Ereignisse auf stdout. Nie `--sandbox`/`sandbox_mode` ergänzen: Das hebt die
 * Lesesperre des Profils ohne Meldung auf.
 */
const args = (build: boolean): readonly string[] => [
  "exec", "--strict-config", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--no-subagents", "--web-search", "disabled",
  "--color", "never", "--json",
  ...config([`default_permissions="${profile(build)}"`]), ...lock(build), ...LOGIN_STORE,
  ...config([
    'approval_policy="never"', "project_doc_max_bytes=0", "project_doc_fallback_filenames=[]", "project_root_markers=[]",
    "skills.include_instructions=false", "skills.bundled.enabled=false", "allow_login_shell=false", "mcp_servers={}",
    ...["apps", "hooks", "plugins", "remote_plugin", "shell_snapshot", "memories", "goals", "browser_use", "computer_use", "image_generation",
      "skill_mcp_dependency_install"].map((f) => `features.${f}=false`),
  ]),
  "-",
];
export const CODEX_ARGS = args(false);
export function jobArgs(build: boolean, model: string, schema?: string) {
  if (!isModelName(model)) throw new Error("Ungültiges Modell.");
  return ["exec", "-m", model, ...(schema ? ["--output-schema", schema] : []), ...args(build).slice(1)];
}

/** Führt `command` ohne Modell unter genau dem Profil aus, das auch die Prüfung nutzt (Sperrprobe). */
export const sandboxArgs = (checkout: string, command: string[], build = false) => ["sandbox", "-P", profile(build), "-C", checkout, ...lock(build), "--", ...command];

const FORBIDDEN = /^(-s|--sandbox|--add-dir|--trust|--approve-for-me|--yolo|--dangerously)|sandbox_mode|forced_login_method|^-c|^--config/;

/**
 * Letzte Prüfung vor dem Start, unabhängig von der Startvorbereitung: Der Befehl endet unverändert mit CODEX_ARGS (zwischen `exec` und
 * dem Rest sind Zusätze wie `-C <ordner>` erlaubt), davor steht nichts Lockerndes, und als root geht es nur über sudo in ein anderes Konto.
 */
export function isLocked(cmd: string[], runnerUid: number, job?: { build: boolean; model: string; schema?: string }): boolean {
  if (job && !isModelName(job.model)) return false;
  const tail = (job ? jobArgs(job.build, job.model, job.schema) : CODEX_ARGS).slice(1), at = cmd.length - tail.length;
  const head = cmd.slice(0, Math.max(at, 0));
  if (head.some(a => /^(-m|--(?:model|output-schema)(?:=|$))/.test(a))) return false;
  if (at < 2 || !tail.every((a, i) => cmd[at + i] === a) || !head.includes("exec") || head.some((a) => FORBIDDEN.test(a))) return false;
  if (runnerUid !== 0) return true;
  return cmd.slice(1, 4).join(" ") === "-n -H -u" && isAccountName(cmd[4]) && cmd[5] === "--";
}

/** Kontoname, der weder root ist noch als UID (`#0`) oder Option (`-x`) gelesen werden kann. */
export const isAccountName = (v: unknown): v is string => typeof v === "string" && /^[a-z_][a-z0-9_.-]{0,63}$/i.test(v) && v.toLowerCase() !== "root";
