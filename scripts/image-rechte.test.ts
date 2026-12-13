// Positivkontrolle (#51, Anforderung 3): Ein Bau aus einem Arbeitsbaum mit Plattenrechten 600/700 ergibt trotzdem
// ein für alle lesbares Job-Image. Ohne Docker: Die COPY- und chmod-Schritte werden aus dem echten image/Dockerfile
// gelesen und auf ein Verzeichnis angewendet, das das Wurzelverzeichnis des Images vertritt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = new URL('..', import.meta.url).pathname;
const DOCKERFILE = readFileSync(join(REPO, 'image', 'Dockerfile'), 'utf8');
// Stand vor #51: nur das x-Bit wird ergänzt, die Leserechte kommen von der Platte des Bau-Rechners.
const ALTER_SCHRITT = 'RUN chmod +x /usr/local/bin/factory-* /factory/entrypoint.sh /factory/preview.sh /factory/improve.sh';

type Schritt = { art: 'COPY'; chmod?: string; quellen: string[]; ziel: string } | { art: 'RUN'; befehl: string };

// Anweisungen des Dockerfiles mit Fortsetzungszeilen, ohne Kommentare.
function anweisungen(text: string): string[] {
  const zeilen: string[] = [];
  let offen = '';
  for (const roh of text.split('\n')) {
    const zeile = roh.trim();
    if (!offen && (zeile === '' || zeile.startsWith('#'))) continue;
    offen += (offen ? ' ' : '') + zeile.replace(/\\$/, '').trim();
    if (!zeile.endsWith('\\')) { zeilen.push(offen); offen = ''; }
  }
  return zeilen;
}

// Die Schritte, die Factory-Dateien ins Image bringen bzw. ihre Rechte setzen: alle COPY sowie RUN, die nur aus chmod bestehen.
function rechteSchritte(text: string): Schritt[] {
  const schritte: Schritt[] = [];
  for (const a of anweisungen(text)) {
    const [kopf, ...rest] = a.split(/\s+/);
    if (kopf === 'COPY') {
      const optionen = rest.filter((w) => w.startsWith('--'));
      const pfade = rest.filter((w) => !w.startsWith('--'));
      const chmod = optionen.find((o) => o.startsWith('--chmod='))?.slice('--chmod='.length);
      schritte.push({ art: 'COPY', chmod, quellen: pfade.slice(0, -1), ziel: pfade[pfade.length - 1] });
    } else if (kopf === 'RUN') {
      const befehl = rest.join(' ');
      if (befehl.split('&&').every((teil) => /^\s*chmod\s/.test(teil))) schritte.push({ art: 'RUN', befehl });
    }
  }
  return schritte;
}

function kopiere(quelle: string, ziel: string, chmod: string | undefined): void {
  const st = lstatSync(quelle);
  if (st.isDirectory()) {
    mkdirSync(ziel, { recursive: true });
    chmodSync(ziel, st.mode & 0o7777);
    for (const name of readdirSync(quelle)) kopiere(join(quelle, name), join(ziel, name), chmod);
  } else {
    copyFileSync(quelle, ziel);
    chmodSync(ziel, st.mode & 0o7777);
  }
  if (chmod) spawnSync('chmod', [chmod, ziel]);
}

// Wendet die Schritte an; `wurzel` vertritt "/" im Image. Elternordner, die COPY anlegt, bekommen wie bei Docker 755.
// Beim COPY eines Ordners wird bewusst ungünstig angenommen, dass der Zielordner die Rechte des Quellordners übernimmt
// (auch ein schon vorhandener wie /usr/local/bin); der Normalisierungsschritt muss ihn dann selbst wieder betretbar machen.
function baue(schritte: Schritt[], baum: string, wurzel: string): void {
  for (const s of schritte) {
    if (s.art === 'COPY') {
      const zielIstOrdner = s.ziel.endsWith('/') || s.quellen.length > 1;
      const ziel = join(wurzel, s.ziel);
      const ordner = zielIstOrdner ? ziel : dirname(ziel);
      if (!existsSync(ordner)) { mkdirSync(ordner, { recursive: true }); chmodSync(ordner, 0o755); }
      for (const q of s.quellen) {
        const quelle = join(baum, q);
        if (statSync(quelle).isDirectory()) {
          mkdirSync(ziel, { recursive: true });
          chmodSync(ziel, statSync(quelle).mode & 0o7777);
          for (const name of readdirSync(quelle)) kopiere(join(quelle, name), join(ziel, name), s.chmod);
        } else {
          kopiere(quelle, zielIstOrdner ? join(ziel, q.split('/').pop()!) : ziel, s.chmod);
        }
      }
    } else {
      // Absolute Pfade auf die Ersatzwurzel umbiegen; Globs wie factory-* löst die Bash dann dort auf.
      const befehl = s.befehl.replace(/(^|\s)\//g, `$1${wurzel}/`);
      const r = spawnSync('bash', ['-c', befehl], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${befehl}\n${r.stderr}`);
    }
  }
}

// Arbeitsbaum wie auf dem Studio: alle Quellen der COPY-Schritte, Dateien 600, Verzeichnisse und Skripte 700.
function arbeitsbaum(schritte: Schritt[], baum: string): void {
  const quellen = schritte.flatMap((s) => (s.art === 'COPY' ? s.quellen : []));
  for (const q of quellen) {
    mkdirSync(dirname(join(baum, q)), { recursive: true });
    kopiere(join(REPO, q), join(baum, q), undefined);
  }
  const verschaerfe = (p: string): void => {
    const st = lstatSync(p);
    if (st.isDirectory()) {
      chmodSync(p, 0o700);
      for (const name of readdirSync(p)) verschaerfe(join(p, name));
    } else {
      chmodSync(p, st.mode & 0o100 ? 0o700 : 0o600);
    }
  };
  for (const name of readdirSync(baum)) verschaerfe(join(baum, name));
}

// Alles, was für einen fremden Nutzer (weder Eigentümer noch Gruppe) nicht lesbar bzw. nicht betretbar ist.
function unlesbar(wurzel: string): string[] {
  const funde: string[] = [];
  const gehe = (p: string): void => {
    const st = lstatSync(p);
    if (st.isDirectory()) {
      if ((st.mode & 0o005) !== 0o005) funde.push(relative(wurzel, p) + '/');
      for (const name of readdirSync(p)) gehe(join(p, name));
    } else if ((st.mode & 0o004) === 0) {
      funde.push(relative(wurzel, p));
    }
  };
  gehe(wurzel);
  return funde;
}

function bauAusStrengemBaum(t: { after: (fn: () => void) => void }, dockerfile: string): string {
  const d = mkdtempSync(join(tmpdir(), 'sf-image-rechte-'));
  t.after(() => { spawnSync('chmod', ['-R', 'u+rwX', d]); rmSync(d, { recursive: true, force: true }); });
  const schritte = rechteSchritte(dockerfile);
  const baum = join(d, 'baum'), wurzel = join(d, 'wurzel');
  mkdirSync(baum); mkdirSync(wurzel); chmodSync(wurzel, 0o755);
  arbeitsbaum(schritte, baum);
  assert.equal(statSync(join(baum, 'image', 'bin', 'factory-report')).mode & 0o777, 0o700, 'Arbeitsbaum ist nicht streng genug');
  assert.equal(statSync(join(baum, 'playbooks', 'factory.md')).mode & 0o777, 0o600, 'Arbeitsbaum ist nicht streng genug');
  assert.equal(statSync(join(baum, 'image', 'bin')).mode & 0o777, 0o700, 'Arbeitsbaum ist nicht streng genug');
  baue(schritte, baum, wurzel);
  return wurzel;
}

test('Bau aus einem Arbeitsbaum mit 600/700-Rechten ergibt ein für alle lesbares Image', (t) => {
  const wurzel = bauAusStrengemBaum(t, DOCKERFILE);
  assert.ok(existsSync(join(wurzel, 'factory', 'openai-worker')), 'COPY-Schritte wurden nicht angewendet');
  assert.deepEqual(unlesbar(wurzel), []);
  // Der Zielordner der Werkzeuge selbst, nicht nur seine Dateien: Im strengen Arbeitsbaum war image/bin/ 700.
  const bin = statSync(join(wurzel, 'usr', 'local', 'bin')).mode & 0o777;
  assert.equal(bin & 0o055, 0o055, `/usr/local/bin hat ${bin.toString(8)}`);
  const report = statSync(join(wurzel, 'usr', 'local', 'bin', 'factory-report')).mode & 0o777;
  assert.equal(report & 0o755, 0o755, `factory-report hat ${report.toString(8)}`);
  for (const skript of ['usr/local/bin/factory-verify', 'usr/local/bin/factory-image-check', 'usr/local/bin/factory-nachweis3-check',
    'factory/entrypoint.sh', 'factory/preview.sh', 'factory/improve.sh']) {
    const modus = statSync(join(wurzel, skript)).mode & 0o777;
    assert.equal(modus & 0o755, 0o755, `${skript} hat ${modus.toString(8)}`);
  }
});

test('Gegenprobe: mit dem alten Schritt (nur chmod +x) blieben Dateien unlesbar', (t) => {
  const chmodZeilen = /^RUN chmod[^\n]*(?:\\\n[^\n]*)*$/gm;
  assert.match(DOCKERFILE, chmodZeilen, 'Dockerfile hat keinen chmod-Schritt');
  const alt = DOCKERFILE.replace(chmodZeilen, '').replace(/^(COPY workflows\/[^\n]*)$/m, `$1\n${ALTER_SCHRITT}`)
    .replace(/--chmod=\S+\s/g, '');
  const wurzel = bauAusStrengemBaum(t, alt);
  const funde = unlesbar(wurzel);
  assert.ok(funde.includes('usr/local/bin/factory-report'), funde.join('\n'));
  assert.ok(funde.includes('factory/playbook.md'), funde.join('\n'));
});
