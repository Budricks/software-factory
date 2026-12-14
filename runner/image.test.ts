// Tests für das Job-Image eines Repos (runner/image.ts). Docker und GitHub sind gefälscht, nie echt.
// Ausführen: node --experimental-strip-types --test runner/image.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerfileRejected, prepareBuild, projectImage, type ImageIo } from "./image.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const BASE_DF = "ARG BASE\nFROM $BASE\nRUN echo hallo\n";

/** Gefälschtes Docker/GitHub: ein Basis-Image, optional ein Repo-Dockerfile, gebaute Tags merken. */
function fake(opts: {
  dockerfile?: { sha: string; content: string }; baseId?: string; existing?: string[];
  ghError?: string; ghResponse?: Record<string, unknown>; ghBody?: string; ghStatus?: string;
  running?: string[]; rmiError?: string[]; listError?: boolean; image?: string;
} = {}) {
  const calls: { cmd: string[]; timeoutMs?: number; dockerfile?: string }[] = [];
  const tags = new Set(opts.existing ?? []);
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const state = { baseId: opts.baseId ?? "sha256:aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111" };
  const io: ImageIo = {
    gh: async (args) => {
      calls.push({ cmd: ["gh", ...args] });
      if (opts.ghError) throw new Error(opts.ghError);
      if (args[0] === "api" && args[1].endsWith("/contents/.factory/Dockerfile")) {
        // Mit --include stellt gh der Antwort Statuszeile und Header voran (Leerzeile davor)
        const head = args.includes("--include") ? `${opts.ghStatus ?? "HTTP/2.0 200 OK"}\r\nContent-Type: application/json\r\n\r\n` : "";
        if (opts.ghBody !== undefined) return head + opts.ghBody;
        if (opts.ghResponse) return head + JSON.stringify(opts.ghResponse);
        if (opts.dockerfile) {
          return head + JSON.stringify({ sha: opts.dockerfile.sha, encoding: "base64", content: b64(opts.dockerfile.content) });
        }
      }
      // So meldet der gh-Aufruf des Runners eine fehlende Datei (runner/main.ts: run())
      throw new Error("gh api repos/a/b/contents/.factory/Dockerfile: gh: Not Found (HTTP 404)");
    },
    docker: async (args, _env, timeoutMs) => {
      const call: { cmd: string[]; timeoutMs?: number; dockerfile?: string } = { cmd: ["docker", ...args], timeoutMs };
      calls.push(call);
      if (args[0] === "image" && args[1] === "inspect" && args[2] === (opts.image ?? "base:latest")) return state.baseId + "\n";
      if (args[0] === "image" && args[1] === "inspect") { if (tags.has(args[2])) return "[]"; throw new Error("No such image"); }
      if (args[0] === "tag") { tags.add(args[2]); return ""; }
      if (args[0] === "images") {
        if (opts.listError) throw new Error("docker images: Daemon nicht erreichbar");
        return [...tags, "<none>:<none>"].join("\n") + "\n";
      }
      if (args[0] === "ps") {
        if (opts.listError) throw new Error("docker ps: Daemon nicht erreichbar");
        return (opts.running ?? []).map((t) => t + "\n").join("");
      }
      if (args[0] === "rmi") {
        if (opts.rmiError?.includes(args[1])) throw new Error(`conflict: unable to remove ${args[1]}`);
        tags.delete(args[1]); return `Untagged: ${args[1]}\n`;
      }
      if (args[0] === "build") {
        const dir = args[args.length - 1];
        call.dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
        tags.add(args[args.indexOf("-t") + 1]);
        return "sha256:neu\n";
      }
      throw new Error(`unerwartet: ${args.join(" ")}`);
    },
    log: (event, data) => { logs.push({ event, data }); },
  };
  const builds = () => calls.filter((c) => c.cmd[1] === "build");
  const removed = () => calls.filter((c) => c.cmd[1] === "rmi").map((c) => c.cmd[2]);
  return { io, calls, builds, state, logs, tags, removed };
}
const cfg = () => ({ image: "base:latest", dataDir: mkdtempSync(join(tmpdir(), "sf-image-")) });

test("Ohne .factory/Dockerfile läuft der Job auf dem konfigurierten Image, ohne Bau", async () => {
  const f = fake();
  assert.equal(await projectImage(cfg(), "a/b", f.io), "base:latest");
  assert.equal(f.builds().length, 0);
});

test("Projekt-Image: Basis per ID an einen lokalen Tag gebunden und als BASE übergeben, Dockerfile unverändert, Zeitlimit 45 min", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef0123", content: BASE_DF } });
  const tag = await projectImage(cfg(), "Org/Mein.Repo", f.io);
  assert.equal(tag, "sf-job-org-mein-repo:0123456789ab-aaaaaaaaaaaa-b2");
  const [build] = f.builds();
  assert.ok(build, "es wurde gebaut");
  const args = build.cmd;
  // BuildKit nimmt "FROM sha256:<id>" nicht zuverlässig an: die geprüfte ID bekommt vorher einen eigenen Tag
  const tagCall = f.calls.find((c) => c.cmd[1] === "tag");
  assert.deepEqual(tagCall?.cmd, ["docker", "tag", "sha256:aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111", "sf-base:aaaaaaaaaaaa"]);
  assert.ok(f.calls.indexOf(tagCall!) < f.calls.indexOf(build), "Tag vor dem Bau");
  assert.equal(args[args.indexOf("--build-arg") + 1], "BASE=sf-base:aaaaaaaaaaaa");
  assert.deepEqual(f.logs.map((l) => l.event), ["image:building", "image:built"], "keine Warnung");
  assert.equal(args[args.indexOf("-t") + 1], tag);
  assert.equal(build.dockerfile, BASE_DF);
  assert.equal(build.timeoutMs, 45 * 60_000);
});

test("Dockerfile mit ${BASE} wird unverändert gebaut", async () => {
  const content = "ARG BASE\nFROM ${BASE}\n";
  const f = fake({ dockerfile: { sha: "fedcba9876543210", content } });
  await projectImage(cfg(), "a/b", f.io);
  assert.equal(f.builds()[0].dockerfile, content);
});

test("Gleiches Dockerfile und gleiche Basis: kein zweiter Bau", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF } });
  const c = cfg();
  const first = await projectImage(c, "a/b", f.io);
  const second = await projectImage(c, "a/b", f.io);
  assert.equal(second, first);
  assert.equal(f.builds().length, 1);
});

test("Vorhandener Tag wird nicht neu gebaut", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: ["sf-job-a-b:0123456789ab-aaaaaaaaaaaa-b2"] });
  assert.equal(await projectImage(cfg(), "a/b", f.io), "sf-job-a-b:0123456789ab-aaaaaaaaaaaa-b2");
  assert.equal(f.builds().length, 0);
});

test("Neues Basis-Image: anderer Tag, Neubau auf der neuen Basis-ID", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF } });
  const c = cfg();
  const old = await projectImage(c, "a/b", f.io);
  f.state.baseId = "sha256:bbbbbbbbbbbb2222222222222222222222222222222222222222222222222222";
  const neu = await projectImage(c, "a/b", f.io);
  assert.notEqual(neu, old);
  assert.equal(neu, "sf-job-a-b:0123456789ab-bbbbbbbbbbbb-b2");
  const builds = f.builds();
  assert.equal(builds.length, 2);
  const args = builds[1].cmd;
  assert.equal(args[args.indexOf("--build-arg") + 1], "BASE=sf-base:bbbbbbbbbbbb");
  assert.ok(f.calls.some((c) => c.cmd.join(" ") === `docker tag ${f.state.baseId} sf-base:bbbbbbbbbbbb`));
  assert.equal(args[args.indexOf("-t") + 1], neu);
});

/** Baut das Dockerfile für Repo a/b und liefert den gebauten Text samt Log. */
async function buildOf(content: string) {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content } });
  const tag = await projectImage(cfg(), "beispiel/projekt", f.io);
  const builds = f.builds();
  assert.equal(builds.length, 1, "genau ein Bau");
  const args = builds[0].cmd;
  return { tag, dockerfile: builds[0].dockerfile, baseArg: args[args.indexOf("--build-arg") + 1], f };
}
const warnings = (f: ReturnType<typeof fake>) => f.logs.filter((l) => l.event === "image:from-ersetzt");

test("Festes FROM software-factory-job:latest wird auf die Basis umgeschrieben und im Log gemeldet", async () => {
  const { tag, dockerfile, f } = await buildOf("FROM software-factory-job:latest\nUSER root\nRUN apt-get update\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nUSER root\nRUN apt-get update\n");
  // Tag-Bindung unverändert: Dockerfile-SHA und Basis-ID
  assert.equal(tag, "sf-job-beispiel-projekt:0123456789ab-aaaaaaaaaaaa-b2");
  const [w] = warnings(f);
  assert.ok(w, "Meldung im Log");
  assert.equal(w.data.repo, "beispiel/projekt");
  assert.equal(w.data.alt, "software-factory-job:latest");
  assert.equal(w.data.basis, "base:latest (sf-base:aaaaaaaaaaaa)");
  assert.match(String(w.data.hinweis), /ARG BASE/);
  assert.match(String(w.data.hinweis), /FROM \$BASE/);
});

test("Festes FROM auf einen anderen Namen (node:20) wird genauso umgeschrieben und gemeldet", async () => {
  const { dockerfile, f } = await buildOf("FROM node:20\nRUN npm -v\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN npm -v\n");
  assert.equal(warnings(f)[0]?.data.alt, "node:20");
});

test("Umschreiben: Kommentare, Parser-Direktiven, kleines from, --platform, Fortsetzungszeile und Stufenname", async () => {
  const content = "# syntax=docker/dockerfile:1\n# Projekt-Image\nfrom --platform=linux/amd64 \\\n  node:20 AS app\nRUN echo FROM x \\\n  echo y\n";
  const { dockerfile, f } = await buildOf(content);
  assert.equal(dockerfile, "# syntax=docker/dockerfile:1\n# Projekt-Image\nFROM sf-base:aaaaaaaaaaaa AS app\nRUN echo FROM x \\\n  echo y\n");
  assert.equal(warnings(f)[0]?.data.alt, "node:20");
});

test("FROM $BASE ohne vorheriges ARG BASE wird ebenfalls auf die Basis umgeschrieben", async () => {
  const { dockerfile, f } = await buildOf("FROM $BASE\nRUN true\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN true\n");
  assert.equal(warnings(f).length, 1);
});

test("ARG BASE mit Kommentar und Direktive davor, FROM ${BASE} AS app: unverändert, keine Warnung", async () => {
  const content = "# syntax=docker/dockerfile:1\n# Basis kommt vom Runner\nARG BASE\nFROM ${BASE} AS app\nRUN true\n";
  const { dockerfile, baseArg, f } = await buildOf(content);
  assert.equal(dockerfile, content);
  assert.equal(baseArg, "BASE=sf-base:aaaaaaaaaaaa");
  assert.equal(warnings(f).length, 0);
});

/** Erwartet die Ablehnung: klare Meldung mit Repo und erwarteter Form, kein Tag, kein Bau. */
async function assertRejected(content: string, reason: RegExp) {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content } });
  await assert.rejects(projectImage(cfg(), "beispiel/projekt", f.io), (e: Error) => {
    assert.match(e.message, /beispiel\/projekt/);
    assert.match(e.message, /ARG BASE/);
    assert.match(e.message, /FROM \$BASE/);
    assert.match(e.message, reason);
    assert.ok(e instanceof DockerfileRejected, "dauerhafte Ablehnung");
    return true;
  });
  assert.equal(f.builds().length, 0, "kein Bau");
  assert.equal(f.calls.filter((c) => c.cmd[1] === "tag").length, 0, "kein Tag");
}

test("Mehrstufiges Dockerfile wird mit klarer Meldung abgelehnt, kein Bau", async () => {
  await assertRejected("FROM node:20 AS bau\nRUN npm ci\nFROM software-factory-job:latest\nCOPY --from=bau /app /app\n", /2 FROM-Zeilen \(mehrstufig\)/);
});

test("Auch ARG BASE / FROM $BASE mit zweiter Stufe wird abgelehnt", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN true\nfrom node:20\n", /mehrstufig/);
});

test("Dockerfile ohne FROM (auch nur auskommentiert oder leer) wird abgelehnt, kein Bau", async () => {
  await assertRejected("# FROM node:20\nRUN echo hallo\n", /keine FROM-Zeile/);
  await assertRejected("", /keine FROM-Zeile/);
});

test("Unlesbares Dockerfile (FROM ohne Image, Binärinhalt) wird abgelehnt, kein Bau", async () => {
  await assertRejected("FROM\nRUN true\n", /nicht lesbare FROM-Zeile/);
  await assertRejected("FROM node:20 extra wort\n", /nicht lesbare FROM-Zeile/);
  await assertRejected("FROM node:20\n\0\0", /keine lesbare Textdatei/);
});

test("FROM im Heredoc-Inhalt zählt nicht als zweite Stufe", async () => {
  const { dockerfile } = await buildOf("FROM node:20\nRUN <<EOF\nFROM etwas\nEOF\nRUN true\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN <<EOF\nFROM etwas\nEOF\nRUN true\n");
});

test("Parser-Direktive escape=` für Fortsetzungszeilen wird beachtet", async () => {
  const { dockerfile } = await buildOf("# escape=`\nFROM `\n  node:20\nRUN echo a `\n  b\n");
  assert.equal(dockerfile, "# escape=`\nFROM sf-base:aaaaaaaaaaaa\nRUN echo a `\n  b\n");
});

test("Tag eines Projekt-Images trägt die Bau-Kennung b2: ein alter Tag (ohne Kennung) wird nicht wiederverwendet", async () => {
  // Vom alten Bau (ohne BASE, auf einem beliebigen FROM) gebaut: gleiche Dockerfile-SHA, gleiche Basis-ID
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: ["sf-job-a-b:0123456789ab-aaaaaaaaaaaa"] });
  assert.equal(await projectImage(cfg(), "a/b", f.io), "sf-job-a-b:0123456789ab-aaaaaaaaaaaa-b2");
  assert.equal(f.builds().length, 1, "neu gebaut");
});

test("Ablehnbares Dockerfile wird auch abgelehnt, wenn sein Tag schon existiert", async () => {
  const f = fake({
    dockerfile: { sha: "0123456789abcdef", content: "FROM a\nFROM b\n" },
    existing: ["sf-job-a-b:0123456789ab-aaaaaaaaaaaa-b2"],
  });
  await assert.rejects(projectImage(cfg(), "a/b", f.io), /mehrstufig/);
});

test("FROM ${BASE:+…} gilt nicht als Basis-Variable und wird auf die Basis umgeschrieben", async () => {
  const { dockerfile, f } = await buildOf("ARG BASE\nFROM ${BASE:+node:20}\nRUN true\n");
  assert.equal(dockerfile, "ARG BASE\nFROM sf-base:aaaaaaaaaaaa\nRUN true\n");
  assert.equal(warnings(f)[0]?.data.alt, "${BASE:+node:20}");
});

test("FROM ${BASE:-…} mit ARG BASE bleibt unverändert", async () => {
  const content = "ARG BASE\nFROM ${BASE:-node:20}\n";
  const { dockerfile, f } = await buildOf(content);
  assert.equal(dockerfile, content);
  assert.equal(warnings(f).length, 0);
});

test("<< in Anführungszeichen ist kein Heredoc: eine zweite Stufe dahinter wird erkannt", async () => {
  await assertRejected("FROM node:20\nRUN echo \"a<<b\" 'c<<d'\nFROM software-factory-job:latest\nRUN true\n", /mehrstufig/);
});

test("<< mitten im Wort ($((1<<y))) ist kein Heredoc und verdeckt kein zweites FROM", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN echo $((1<<y))\nFROM node:20\ny\n", /2 FROM-Zeilen \(mehrstufig\)/);
});

test("Echter Heredoc mit FROM-Zeile bei ARG BASE / FROM $BASE: einstufig, unverändert gebaut", async () => {
  const content = "ARG BASE\nFROM $BASE\nRUN <<EOF\nFROM irgendwas\nEOF\n";
  const { dockerfile } = await buildOf(content);
  assert.equal(dockerfile, content);
});

test("Heredoc-Formen wie bei BuildKit: Ziffern davor, <<-, Anführungszeichen um den Namen", async () => {
  for (const marke of ["3<<EOF", "<<-EOF", '<<"EOF"', "<<'EOF'", "<<-'EOF'"]) {
    const { dockerfile } = await buildOf(`FROM node:20\nRUN cat ${marke} > /a\nFROM etwas\nEOF\nRUN true\n`);
    assert.equal(dockerfile, `FROM sf-base:aaaaaaaaaaaa\nRUN cat ${marke} > /a\nFROM etwas\nEOF\nRUN true\n`, marke);
  }
});

test("<<< (Here-String) und << in Anführungszeichen eröffnen keinen Heredoc", async () => {
  await assertRejected("FROM node:20\nRUN cat <<<EOF\nFROM etwas\nEOF\n", /mehrstufig/);
  await assertRejected("FROM node:20\nRUN echo \"<<EOF\" '<<EOF'\nFROM etwas\nEOF\n", /mehrstufig/);
});

test("Sicherung: FROM am Zeilenanfang nach einer Fortsetzungszeile wird als mehrstufig abgelehnt", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN echo a \\\n  from node:20\nRUN true\n", /weitere FROM-Zeile \(Zeile 4, mehrstufig\)/);
  await assertRejected("FROM node:20\nRUN echo a \\\n# Kommentar\nFROM etwas AS x\n", /weitere FROM-Zeile \(Zeile 4, mehrstufig\)/);
});

test("Sicherung greift nicht bei Wörtern wie from-paket oder FROM als Teil einer Fortsetzung der FROM-Anweisung", async () => {
  const { dockerfile } = await buildOf("FROM \\\n  node:20\nRUN apt-get install \\\n  from-paket \\\n  fromage\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN apt-get install \\\n  from-paket \\\n  fromage\n");
});

test("Fortsetzungszeile mit << direkt am Anfang: wie bei BuildKit ohne Leerzeichen angehängt, also kein Heredoc", async () => {
  // BuildKit liest "RUN echo ok<<'#x'" (kein Heredoc), danach FROM evil:latest als zweite Stufe
  await assertRejected("ARG BASE\nFROM $BASE\nRUN echo ok\\\n<<'#x'\nFROM evil:latest\n#x\n", /mehrstufig/);
});

test("Leerzeichen vor dem Fortsetzungszeichen bleibt erhalten: << am Anfang der Folgezeile ist dann ein Heredoc", async () => {
  const content = "ARG BASE\nFROM $BASE\nRUN cat \\\n<<EOF\nFROM etwas\nEOF\n";
  const { dockerfile } = await buildOf(content);
  assert.equal(dockerfile, content);
});

test("Ende-Markierung wie bei BuildKit genau verglichen: \" EOF\" beendet keinen Heredoc und verdeckt kein FROM", async () => {
  // BuildKit: EOF endet erst an der genauen Zeile "EOF", danach ist FROM evil:latest eine zweite Stufe
  await assertRejected("ARG BASE\nFROM $BASE\nRUN <<EOF\n EOF\nRUN <<'#x'\nEOF\nFROM evil:latest\n#x\n", /mehrstufig/);
  await assertRejected("ARG BASE\nFROM $BASE\nRUN <<EOF\nEOF \nRUN <<'#x'\nEOF\nFROM evil:latest\n#x\n", /mehrstufig/);
});

test("<<- entfernt vor der Ende-Markierung nur Tabs", async () => {
  const content = "ARG BASE\nFROM $BASE\nRUN <<-EOF\n\techo FROM x\n\tEOF\n";
  assert.equal((await buildOf(content)).dockerfile, content);
  await assertRejected("ARG BASE\nFROM $BASE\nRUN <<-EOF\n  EOF\nRUN <<'#x'\nEOF\nFROM evil:latest\n#x\n", /mehrstufig/);
});

test("Fortsetzung nur bei Leerzeichen oder Tabs nach dem Fortsetzungszeichen, wie bei BuildKit", async () => {
  // Seitenvorschub nach \: bei BuildKit keine Fortsetzung, die LABEL-Zeile ist eigenständig
  await assertRejected("ARG BASE\nFROM $BASE\nRUN true #\"\\\f\nLABEL x=\" <<#x y=\"\nFROM evil:latest\n#x\n", /mehrstufig/);
});

test("Leerraum wie bei Go: U+0085 vor FROM zählt als Einrückung", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN true\n\u0085FROM evil:latest\n", /mehrstufig/);
});

test("Heredoc-Wörter werden nur an Leerzeichen und Tabs getrennt: U+FEFF davor eröffnet keinen Heredoc", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN echo x\ufeff<<'#x'\nFROM evil:latest\n#x\n", /mehrstufig/);
});

test("Abnahme B2: ${x vor << (BuildKits Lexer scheitert, kein Heredoc) verdeckt kein zweites FROM", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN echo ${x <<'#x'\nFROM evil:latest\n#x\n", /mehrstufig/);
});

test("Abnahme B3: << mit Leerraum dahinter (bei BuildKit ein Heredoc) verdeckt kein zweites FROM", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN << A\nRUN <<'#B'\nA\nFROM evil:latest\n#B\n", /mehrstufig/);
});

test("Abnahme B4: ONBUILD RUN << (bei BuildKit ein Heredoc) verdeckt kein zweites FROM", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nONBUILD RUN <<A\nRUN <<'#B'\nA\nFROM evil:latest\n#B\n", /mehrstufig/);
});

test("Abnahme B5: mehrere \\r am Ende der Ende-Markierung beenden den Heredoc wie bei BuildKit, kein verdecktes FROM", async () => {
  // BuildKit kürzt am Zeilenende alle \r und \n (trimNewline): "EOF\r\r" beendet den Heredoc, FROM evil:latest ist Stufe 2
  // (Das EOF am Ende hält die Datei für einen Leser, der dort nicht endet, gültig: FROM läge dann im Heredoc.)
  await assertRejected("ARG BASE\nFROM $BASE\nRUN <<EOF\necho hi\nEOF\r\r\nFROM evil:latest\nRUN echo \\\nEOF\n", /mehrstufig/);
});

test("Gegenprobe zu B5: gültige Datei mit \\r\\n-Zeilenenden und Heredoc ohne weiteres FROM wird angenommen", async () => {
  const content = "ARG BASE\r\nFROM $BASE\r\nRUN <<EOF\r\necho FROM hallo\r\nEOF\r\nRUN echo fertig\r\n";
  assert.equal((await buildOf(content)).dockerfile, content);
});

test("Heredoc nur bei eindeutiger Zeile sicher: sonst zählt auch FROM im Heredoc als zweite Stufe", async () => {
  // Zeichen, bei denen BuildKits Lexer anders zerlegen könnte ($, `, \, Anführungszeichen außerhalb des Namens)
  for (const zeile of ["RUN echo $HOME <<EOF", "RUN echo `x` <<EOF", "RUN echo \"a b\" <<EOF", "RUN <<EOF <<<x", "COPY --chmod=$M <<EOF /a"]) {
    await assertRejected(`ARG BASE\nFROM $BASE\n${zeile}\nFROM etwas\nEOF\n`, /mehrstufig/).catch((e) => {
      throw new Error(`${zeile}: ${e.message}`);
    });
  }
  // Exotischer Leerraum (am Ende von JavaScript weggekürzt, bei BuildKit womöglich Teil des Namens)
  await assertRejected("ARG BASE\nFROM $BASE\nRUN <<EOF\u00a0\nEOF\nRUN <<B\nEOF\u00a0\nFROM evil:latest\nB\n", /mehrstufig/);
  // Ein zweideutiges << irgendwo im Dockerfile hebt die Ausnahme für alle Heredocs auf
  await assertRejected("ARG BASE\nFROM $BASE\nLABEL a=b<<c\nRUN <<EOF\nFROM etwas\nEOF\n", /mehrstufig/);
  // Ohne FROM im Heredoc bleiben solche Zeilen erlaubt
  const content = "ARG BASE\nFROM $BASE\nRUN cat $HOME <<EOF\necho hallo\nEOF\nONBUILD RUN <<A\nA\n";
  assert.equal((await buildOf(content)).dockerfile, content);
});

test("Über Fortsetzungszeilen geteiltes FROM wird auch bei zweideutigem Heredoc als zweite Stufe erkannt", async () => {
  // BuildKit: kein Heredoc (Lexer scheitert an ${x), "FR\\" + "OM evil:latest" ergibt FROM evil:latest
  await assertRejected("ARG BASE\nFROM $BASE\nRUN echo ${x <<'#x'\nFR\\\nOM evil:latest\n#x\n", /mehrstufig/);
  // Auch mit Kommentar zwischen den Teilen und mit escape=`
  await assertRejected("ARG BASE\nFROM $BASE\nRUN << A\nf\\\n# x\nrom evil:latest\nA\n", /mehrstufig/);
  await assertRejected("# escape=`\nARG BASE\nFROM $BASE\nRUN << A\nFRO`\nM evil:latest\nA\n", /mehrstufig/);
});

test("JSON-Form (RUN [] <<EOF) ist bei BuildKit kein Heredoc und verdeckt kein zweites FROM", async () => {
  await assertRejected("ARG BASE\nFROM $BASE\nRUN [] <<EOF\nFROM evil:latest\nRUN echo \\\nEOF\n", /mehrstufig/);
  await assertRejected("ARG BASE\nFROM $BASE\nRUN --network=none [ ] <<EOF\nFROM evil:latest\nEOF\n", /mehrstufig/);
});

test("Viele Fortsetzungszeilen (nahe 1 MB) werden in linearer Zeit geprüft", { timeout: 5000 }, async () => {
  for (const zeile of ["f\\\n", "  \\\n", "echo a \\\n"]) {
    const content = `ARG BASE\nFROM $BASE\nRUN true \\\n${zeile.repeat(200_000)}x\n`;
    assert.equal((await buildOf(content)).dockerfile, content);
  }
});

test("Parser-Direktive nach Leerraum wie bei Go und nach BOM wird wie bei BuildKit erkannt", async () => {
  // BuildKit kürzt vor der Direktive jeden Go-Leerraum: escape=` gilt, "FR`" + "OM evil:latest" ist eine zweite Stufe
  await assertRejected("\v# escape=`\nARG BASE\nFROM $BASE\nFR`\nOM evil:latest\n", /mehrstufig/);
  await assertRejected("\u00a0# escape=`\nARG BASE\nFROM $BASE\nFR`\nOM evil:latest\n", /mehrstufig/);
  // BuildKit entfernt ein BOM am Dateianfang
  await assertRejected("\ufeff# escape=`\nARG BASE\nFROM $BASE\nFR`\nOM evil:latest\n", /mehrstufig/);
  const content = "\ufeffARG BASE\nFROM $BASE\n";
  assert.equal(prepareBuild("a/b", content, "sf-base:abc").dockerfile, content);
});

test("U+FEFF am Zeilenanfang führt nicht zum Absturz (unbekannte Anweisung, an der BuildKit selbst scheitert)", async () => {
  for (const content of ["ARG BASE\nFROM $BASE\n\ufeff\n", "ARG BASE\nFROM $BASE\n\ufeffRUN true\n"]) {
    assert.equal(prepareBuild("a/b", content, "sf-base:abc").dockerfile, content);
  }
});

test("Anweisung ohne Inhalt (nur Fortsetzungszeichen am Dateiende) ist eine dauerhafte Ablehnung, kein Absturz", async () => {
  assert.throws(() => prepareBuild("a/b", "ARG BASE\nFROM $BASE\n\\\n", "sf-base:abc"), DockerfileRejected);
});

test("Eindeutige Heredocs mit FROM-Text bleiben erlaubt (Flags, Umleitungen, mehrere Heredocs)", async () => {
  const content = "ARG BASE\nFROM $BASE\nRUN --mount=type=cache,target=/root/.npm cat <<A 2>&1 >/dev/null <<-\"B_2\"\nFROM a\nA\n\tFROM b\n\tB_2\nCOPY <<EOF /datei\nFROM c\nEOF\n";
  assert.equal((await buildOf(content)).dockerfile, content);
});

test("Heredoc ohne Ende-Markierung wird als unlesbar abgelehnt", async () => {
  await assertRejected("FROM node:20\nRUN <<EOF\necho a\nFROM etwas\n", /Heredoc/);
});

test("Nach einer unbekannten Direktive zählt ein späteres # escape= nur als Kommentar", async () => {
  // Wäre escape=` aktiv, hinge "FROM b" als Fortsetzung am RUN und es gäbe nur eine Stufe
  await assertRejected("# foo=bar\n# escape=`\nFROM node:20\nRUN echo a `\nFROM b\n", /mehrstufig/);
});

test("Fehlende .factory/Dockerfile (404): konfiguriertes Image", async () => {
  const f = fake({ ghError: "gh api repos/a/b/contents/.factory/Dockerfile: gh: Not Found (HTTP 404)" });
  assert.equal(await projectImage(cfg(), "a/b", f.io), "base:latest");
});

test("Anderer GitHub-Fehler beim Lesen der .factory/Dockerfile: klarer Fehler statt Standard-Image", async () => {
  const f = fake({ ghError: "gh api repos/a/b/contents/.factory/Dockerfile: gh: Server Error (HTTP 502)" });
  await assert.rejects(projectImage(cfg(), "a/b", f.io), (e: Error) => {
    assert.match(e.message, /a\/b/);
    assert.match(e.message, /\.factory\/Dockerfile/);
    assert.match(e.message, /HTTP 502/);
    return true;
  });
  assert.equal(f.builds().length, 0);
});

test("Zu große .factory/Dockerfile (kein Inhalt von der API) wird mit Größen-Hinweis abgelehnt", async () => {
  const f = fake({ ghResponse: { sha: "0123456789abcdef", encoding: "none", content: "", size: 2_000_000 } });
  await assert.rejects(projectImage(cfg(), "a/b", f.io), /zu groß/);
  assert.equal(f.builds().length, 0);
});

test("Gültiger Text mit U+FFFD wird gebaut, ungültiges UTF-8 abgelehnt", async () => {
  const { dockerfile } = await buildOf("FROM node:20\nRUN echo \uFFFD\n");
  assert.equal(dockerfile, "FROM sf-base:aaaaaaaaaaaa\nRUN echo \uFFFD\n");
  const f = fake({ ghResponse: { sha: "0123456789abcdef", encoding: "base64",
    content: Buffer.concat([Buffer.from("FROM node:20\nRUN echo "), Buffer.from([0xff, 0xfe])]).toString("base64") } });
  await assert.rejects(projectImage(cfg(), "a/b", f.io), /keine lesbare Textdatei/);
});

test("Dauerhafte Ablehnungen (zu groß, kein UTF-8) sind DockerfileRejected", async () => {
  const big = fake({ ghResponse: { sha: "0123456789abcdef", encoding: "none", content: "", size: 2_000_000 } });
  await assert.rejects(projectImage(cfg(), "a/b", big.io), (e: Error) => e instanceof DockerfileRejected && /zu groß/.test(e.message));
  const binary = fake({ ghResponse: { sha: "0123456789abcdef", encoding: "base64", content: Buffer.from([0xff, 0xfe]).toString("base64") } });
  await assert.rejects(projectImage(cfg(), "a/b", binary.io), (e: Error) => e instanceof DockerfileRejected && /keine lesbare Textdatei/.test(e.message));
});

test("Vorübergehende GitHub-Fehler (5xx, Zeitlimit, Rate-Limit) sind keine dauerhafte Ablehnung", async () => {
  for (const error of [
    "gh api repos/a/b/contents/.factory/Dockerfile: gh: Server Error (HTTP 502)",
    "gh api repos/a/b/contents/.factory/Dockerfile: Zeitlimit überschritten",
    "gh api repos/a/b/contents/.factory/Dockerfile: gh: API rate limit exceeded (HTTP 403)",
  ]) {
    const f = fake({ ghError: error });
    await assert.rejects(projectImage(cfg(), "a/b", f.io), (e: Error) => !(e instanceof DockerfileRejected) && /\.factory\/Dockerfile/.test(e.message));
  }
});

test("Ordner statt .factory/Dockerfile (API liefert eine Liste): keine Datei, nicht „zu groß“", async () => {
  const f = fake({ ghBody: JSON.stringify([{ type: "file", name: "a", path: ".factory/Dockerfile/a", sha: "1" }]) });
  await assert.rejects(projectImage(cfg(), "a/b", f.io), (e: Error) => {
    assert.ok(e instanceof DockerfileRejected, "dauerhafte Ablehnung");
    assert.match(e.message, /\.factory\/Dockerfile ist keine Datei \(Ordner\/Verweis\)/);
    assert.doesNotMatch(e.message, /zu groß/);
    return true;
  });
  assert.equal(f.builds().length, 0);
});

test("Verweis statt .factory/Dockerfile (Symlink, Submodul): keine Datei, nicht „zu groß“", async () => {
  for (const response of [
    { type: "symlink", target: "../anderswo", sha: "0123456789abcdef", size: 11 },
    { type: "submodule", submodule_git_url: "https://github.com/x/y.git", sha: "0123456789abcdef", size: 0 },
  ]) {
    const f = fake({ ghResponse: response });
    await assert.rejects(projectImage(cfg(), "a/b", f.io), (e: Error) => {
      assert.ok(e instanceof DockerfileRejected, "dauerhafte Ablehnung");
      assert.match(e.message, /\.factory\/Dockerfile ist keine Datei \(Ordner\/Verweis\)/);
      assert.doesNotMatch(e.message, /zu groß/);
      return true;
    });
    assert.equal(f.builds().length, 0);
  }
});

test("GitHub antwortet ohne JSON: verständliche Meldung mit HTTP-Status, vorübergehend, kein Parser-Fehler", async () => {
  const f = fake({ ghBody: "<html><body>Unicorn!</body></html>", ghStatus: "HTTP/2.0 200 OK" });
  await assert.rejects(projectImage(cfg(), "a/b", f.io), (e: Error) => {
    assert.ok(!(e instanceof DockerfileRejected), "keine dauerhafte Ablehnung");
    assert.ok(!(e instanceof SyntaxError), "kein roher Parser-Fehler");
    assert.match(e.message, /a\/b/);
    assert.match(e.message, /\.factory\/Dockerfile/);
    assert.match(e.message, /kein JSON/);
    assert.match(e.message, /HTTP 200/);
    assert.match(e.message, /später erneut versucht/);
    assert.doesNotMatch(e.message, /Unexpected token|JSON\.parse/);
    return true;
  });
  assert.equal(f.builds().length, 0);
});

test("GitHub liefert JSON, das weder Objekt noch Liste ist: unerwartete Antwort mit HTTP-Status, vorübergehend", async () => {
  for (const body of ["null", "\"text\"", "42", "true"]) {
    const f = fake({ ghBody: body, ghStatus: "HTTP/2.0 200 OK" });
    await assert.rejects(projectImage(cfg(), "a/b", f.io), (e: Error) => {
      assert.ok(!(e instanceof DockerfileRejected), `${body}: keine dauerhafte Ablehnung`);
      assert.match(e.message, /\.factory\/Dockerfile/);
      assert.match(e.message, /unerwartete Antwort/);
      assert.match(e.message, /HTTP 200/);
      assert.match(e.message, /später erneut versucht/);
      assert.doesNotMatch(e.message, /keine Datei/);
      return true;
    });
    assert.equal(f.builds().length, 0);
  }
});

// Aufräumen nach erfolgreichem Bau (#100)
const OLD_SAME = "sf-job-a-b:111111111111-cccccccccccc-b2";
const OLD_SAME_NOB2 = "sf-job-a-b:222222222222-cccccccccccc";
const OTHER = "sf-job-a-bc:333333333333-cccccccccccc-b2";
const OLD_BASE = "sf-base:cccccccccccc";
const NEW_TAG = "sf-job-a-b:0123456789ab-aaaaaaaaaaaa-b2";
const NEW_BASE = "sf-base:aaaaaaaaaaaa";

test("Nach dem Bau: alte Tags desselben Projekts und ungenutzte sf-base-Tags werden gelöscht", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: [OLD_SAME, OLD_SAME_NOB2, OLD_BASE] });
  assert.equal(await projectImage(cfg(), "a/b", f.io), NEW_TAG);
  assert.deepEqual(f.removed().sort(), [OLD_SAME, OLD_SAME_NOB2, OLD_BASE].sort());
  assert.ok(f.calls.findIndex((c) => c.cmd[1] === "rmi") > f.calls.indexOf(f.builds()[0]), "erst nach dem Bau");
  assert.deepEqual([...f.tags].sort(), [NEW_BASE, NEW_TAG].sort());
});

test("Aufräumen: sf-job-Tags eines anderen Projekts bleiben", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: [OTHER, "sf-job-x-y:444444444444-aaaaaaaaaaaa-b2"] });
  await projectImage(cfg(), "a/b", f.io);
  assert.deepEqual(f.removed(), []);
  assert.ok(f.tags.has(OTHER) && f.tags.has("sf-job-x-y:444444444444-aaaaaaaaaaaa-b2"));
});

test("Aufräumen: von laufenden Containern genutzte Tags, das Standard-Image und das neue Image samt Basis-Tag bleiben", async () => {
  const image = "sf-base:dddddddddddd"; // Standard-Image, das zufällig wie ein sf-base-Tag heißt
  const f = fake({
    dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, image,
    existing: [image, OLD_SAME, OLD_SAME_NOB2, OLD_BASE, "sf-base:eeeeeeeeeeee"],
    running: [OLD_SAME, "ubuntu:24.04"],
  });
  const c = { ...cfg(), image };
  assert.equal(await projectImage(c, "a/b", f.io), NEW_TAG);
  assert.deepEqual(f.removed().sort(), [OLD_SAME_NOB2, "sf-base:eeeeeeeeeeee"].sort());
  for (const t of [image, OLD_SAME, OLD_BASE, NEW_TAG, NEW_BASE]) assert.ok(f.tags.has(t), `${t} bleibt`);
});

test("Aufräumen: der sf-base-Tag unter einem laufenden oder bleibenden sf-job-Image bleibt", async () => {
  // docker ps zeigt nur das Projekt-Image eines Containers, nicht den sf-base-Tag darunter: Die Basis steht im Tag
  const OTHER_BASE = "sf-base:ffffffffffff";
  const OTHER_KEPT = "sf-job-x-y:444444444444-ffffffffffff-b2";
  const f = fake({
    dockerfile: { sha: "0123456789abcdef", content: BASE_DF },
    existing: [OLD_SAME, OLD_BASE, OTHER_KEPT, OTHER_BASE, "sf-base:eeeeeeeeeeee"],
    running: [OLD_SAME],
  });
  assert.equal(await projectImage(cfg(), "a/b", f.io), NEW_TAG);
  assert.deepEqual(f.removed(), ["sf-base:eeeeeeeeeeee"]);
  for (const t of [OLD_SAME, OLD_BASE, OTHER_KEPT, OTHER_BASE, NEW_TAG, NEW_BASE]) assert.ok(f.tags.has(t), `${t} bleibt`);
});

test("Aufräumen: ein Löschfehler ist nur ein Log-Eintrag, der Job bekommt den neuen Tag", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: [OLD_SAME, OLD_BASE], rmiError: [OLD_SAME] });
  assert.equal(await projectImage(cfg(), "a/b", f.io), NEW_TAG);
  assert.deepEqual(f.removed().sort(), [OLD_SAME, OLD_BASE].sort(), "nach dem Fehler wird weiter aufgeräumt");
  const errors = f.logs.filter((l) => l.event === "image:aufraeumen-fehler");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].data.tag, OLD_SAME);
  assert.match(String(errors[0].data.fehler), /conflict/);
});

test("Aufräumen: ein Fehler beim Auflisten ist nur ein Log-Eintrag, nichts wird gelöscht", async () => {
  const f = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: [OLD_SAME], listError: true });
  assert.equal(await projectImage(cfg(), "a/b", f.io), NEW_TAG);
  assert.deepEqual(f.removed(), []);
  assert.equal(f.logs.filter((l) => l.event === "image:aufraeumen-fehler").length, 1);
});

test("Aufräumen: ohne Neubau (Tag existiert schon, kein Dockerfile, Bau fehlgeschlagen) wird nichts gelöscht", async () => {
  const exists = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: [NEW_TAG, OLD_SAME, OLD_BASE] });
  assert.equal(await projectImage(cfg(), "a/b", exists.io), NEW_TAG);
  const none = fake({ existing: [OLD_SAME, OLD_BASE] });
  assert.equal(await projectImage(cfg(), "a/b", none.io), "base:latest");
  const failing = fake({ dockerfile: { sha: "0123456789abcdef", content: BASE_DF }, existing: [OLD_SAME, OLD_BASE] });
  const docker = failing.io.docker;
  failing.io.docker = async (args, env, t) => { if (args[0] === "build") throw new Error("Bau fehlgeschlagen"); return docker(args, env, t); };
  await assert.rejects(projectImage(cfg(), "a/b", failing.io), /Bau fehlgeschlagen/);
  for (const f of [exists, none, failing]) {
    assert.ok(!f.calls.some((c) => ["images", "ps", "rmi"].includes(c.cmd[1])), "kein Aufräumen");
  }
});
