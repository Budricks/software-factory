// Gemeinsame Prüfung der Tests: Trägt ein tatsächlich übergebener Codex-Aufruf alle Sperren? Erwartungen bewusst ausgeschrieben.

import assert from "node:assert/strict";

/** Werte aller `-c`-Angaben; doppelte Schlüssel sind ein Fehler, weil die spätere Angabe die frühere aufhebt. */
function overrides(args: string[]): Map<string, string> {
  const found = new Map<string, string>();
  args.forEach((a, i) => {
    if (a !== "-c") return;
    const [, key, value] = /^([^=]+)=(.*)$/s.exec(args[i + 1])!;
    assert.ok(!found.has(key), `${key} steht doppelt`);
    found.set(key, value);
  });
  return found;
}

/** Profil mit Lese-, Schreib- und Netzsperre; gilt für `codex exec` und die Sperrprobe `codex sandbox`. */
export function assertProfile(args: string[]) {
  const c = overrides(args);
  const files = c.get("permissions.factory-review.filesystem") ?? "";
  for (const x of ['":root"="deny"', '":minimal"="read"', '":tmpdir"="deny"', '":slash_tmp"="deny"', '"/private/tmp"="deny"', '"/private/var/tmp"="deny"', '":workspace_roots"={"."="read"}']) {
    assert.ok(files.includes(x), x);
  }
  assert.doesNotMatch(files, /write/, "nirgends Schreibrechte");
  assert.equal(c.get("permissions.factory-review.network"), "{enabled=false}");
  assert.match(c.get("shell_environment_policy") ?? "", /^\{inherit="none",ignore_default_excludes=false,/);
}

export function assertLocked(args: string[]) {
  assertProfile(args);
  const c = overrides(args);
  const want: Record<string, string> = {
    default_permissions: '"factory-review"', approval_policy: '"never"', project_doc_max_bytes: "0", project_doc_fallback_filenames: "[]",
    project_root_markers: "[]", "skills.include_instructions": "false", "skills.bundled.enabled": "false", allow_login_shell: "false",
    cli_auth_credentials_store: '"file"', mcp_servers: "{}", "features.apps": "false", "features.hooks": "false", "features.plugins": "false",
  };
  for (const [key, value] of Object.entries(want)) assert.equal(c.get(key), value, key);
  for (const flag of ["--strict-config", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--no-subagents"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--web-search") + 1], "disabled");
  assert.doesNotMatch(args.join("\n"), /^(--sandbox|-s$|--add-dir|--trust|--approve-for-me|--dangerously|--yolo)|sandbox_mode|forced_login_method/m);
}
