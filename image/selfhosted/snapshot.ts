import { createHash } from 'node:crypto';
import { constants, createReadStream, readFileSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { MODEL_ALIAS, MODEL_REVISION, VLLM_IMAGE } from './profile.ts';

export type SnapshotFile = { path: string; size: number } & ({ sha256: string } | { gitBlob: string });
const MAX_BYTES = 100_000_000_000;
const within = (root: string, path: string) => { const r = relative(root, path); return r === '' || (!r.startsWith(`..${sep}`) && r !== '..'); };

/** Nur lesen; alle Dateien der gepinnten Inventarliste prüfen. Kein Lock, chmod, Rename oder Download auf dem Volume. */
export async function servingPlan(snapshot: string, local: string,
  manifest: SnapshotFile[] = JSON.parse(readFileSync(new URL('./snapshot-manifest.json', import.meta.url), 'utf8')), context = 32_768) {
  if (![32_768, 65_536, 131_072].includes(context)) throw new Error('Kontext muss ausdrücklich gewählt werden.');
  const root = await realpath(snapshot).catch(() => { throw new Error('Snapshot fehlt.'); });
  const disk = await realpath(local);
  if (within(root, disk) || within(disk, root)) throw new Error('Lokaler Cache und Snapshot müssen getrennt liegen.');
  if (basename(root) !== MODEL_REVISION || !manifest.length) throw new Error('Snapshot-Revision oder Inventar fehlt.');
  const files = new Set<string>();
  let bytesRead = 0;
  for (const file of manifest) {
    // Das gepinnte Inventar besteht nur aus Dateien auf oberster Ebene. Keine Pfadtraversierung oder Symlinks.
    if (!/^[A-Za-z0-9_.-]+$/.test(file.path) || file.path === '.' || file.path === '..' || files.has(file.path) ||
        !Number.isSafeInteger(file.size) || file.size < 0 || bytesRead + file.size > MAX_BYTES) throw new Error('Snapshot-Inventar ungültig oder über 100 GB.');
    files.add(file.path);
    const path = join(root, file.path);
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.size !== file.size) throw new Error(`Snapshot unvollständig: ${file.path}`);
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = await fd.stat();
      if (!current.isFile() || current.size !== file.size) throw new Error(`Snapshot verändert: ${file.path}`);
      const hash = createHash('sha256' in file ? 'sha256' : 'sha1');
      if ('gitBlob' in file) hash.update(`blob ${file.size}\0`);
      let read = 0;
      for await (const chunk of createReadStream(path, { fd: fd.fd, autoClose: false })) {
        read += chunk.length;
        if (read > file.size) throw new Error(`Snapshot verändert: ${file.path}`);
        hash.update(chunk);
      }
      if (read !== file.size || hash.digest('hex') !== ('sha256' in file ? file.sha256 : file.gitBlob)) {
        throw new Error(`Snapshot-Prüfsumme stimmt nicht: ${file.path}`);
      }
      bytesRead += read;
    } finally { await fd.close(); }
  }
  const cache = (name: string) => join(disk, name);
  for (const name of ['hf', 'hub', 'xdg', 'vllm', 'triton', 'torch', 'cuda', 'tmp']) {
    const info = await lstat(cache(name)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (info && !info.isDirectory()) throw new Error('Lokaler Cache muss ein Verzeichnis ohne Symlink sein.');
  }
  return { image: VLLM_IMAGE, bytesRead, context,
    args: [root, '--served-model-name', MODEL_ALIAS, '--language-model-only', '--reasoning-parser', 'qwen3',
      '--enable-auto-tool-choice', '--tool-call-parser', 'qwen3_coder', '--max-model-len', String(context), '--host', '127.0.0.1'],
    env: { HF_HOME: cache('hf'), HF_HUB_CACHE: cache('hub'), XDG_CACHE_HOME: cache('xdg'), VLLM_CACHE_ROOT: cache('vllm'),
      TRITON_CACHE_DIR: cache('triton'), TORCHINDUCTOR_CACHE_DIR: cache('torch'), CUDA_CACHE_PATH: cache('cuda'), TMPDIR: cache('tmp'),
      HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
  };
}
