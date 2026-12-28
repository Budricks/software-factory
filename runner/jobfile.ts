// Lesen aus Job-Ordnern. Der Container kann dort beliebige Dateien anlegen, auch Symlinks auf Dateien des Servers.
// Der Runner läuft als root: Er liest dort deshalb nur normale Dateien und folgt keinen Links.

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** Liest eine normale Datei (keine Symlinks, keine Geräte oder Pipes). Bei großen Dateien das Ende oder bei ganz=true nichts.
 * Mit striktUtf8=true löst ungültiges UTF-8 einen Lesefehler aus, statt Bytes durch Ersatzzeichen zu ersetzen. */
export function readJobFile(path: string, maxBytes = 1_000_000, ganz = false, striktUtf8 = false): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (ganz && st.size > maxBytes)) return null;
    const len = Math.min(st.size, maxBytes);
    const start = st.size - len;
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    const bytes = buf.subarray(0, off);
    return striktUtf8 ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : bytes.toString("utf8");
  } finally { closeSync(fd); }
}

/**
 * Liest eine normale Datei (gleiche Regeln wie readJobFile) zeilenweise in Blöcken, mit wenig Speicher: höchstens die letzten
 * `maxBytes` und nicht vor Byte `from`. Schneidet `maxBytes` den Anfang ab, entfällt die angeschnittene erste Zeile (`cut`).
 * `onLine` erhält die Zeile ohne Zeilenende (null, wenn sie länger als `maxLineBytes` ist; ihr Inhalt wird dann nicht gehalten)
 * und den Byte-Versatz hinter ihr. Die Zeile ist nur während des Aufrufs gültig (der Block wird wiederverwendet). Liefert null, wenn die Datei fehlt oder keine normale Datei ist.
 */
export function scanJobFileLines(path: string, o: { maxBytes: number; from?: number; maxLineBytes?: number; chunkBytes?: number },
  onLine: (line: Buffer | null, end: number) => void): { size: number; cut: boolean } | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const size = st.size;
    const maxLine = o.maxLineBytes ?? 16_000_000;
    const cut = size - o.maxBytes > (o.from ?? 0);
    let pos = Math.max(o.from ?? 0, size - o.maxBytes);
    const buf = Buffer.alloc(Math.min(o.chunkBytes ?? 1_000_000, Math.max(size - pos, 1)));
    let parts: Buffer[] = [];
    let partLen = 0;
    let skip = cut; // angeschnittene erste Zeile verwerfen
    let tooLong = false;
    const emit = (end: number) => {
      if (!skip) onLine(tooLong ? null : Buffer.concat(parts, partLen), end);
      skip = false; tooLong = false; parts = []; partLen = 0;
    };
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (n <= 0) break;
      let i = 0;
      while (i < n) {
        const nl = buf.indexOf(10, i);
        const stop = nl === -1 || nl >= n ? n : nl;
        if (stop < n && partLen === 0 && !skip && !tooLong && stop - i <= maxLine) {
          onLine(buf.subarray(i, stop), pos + stop + 1); // ganze Zeile im Block: ohne Kopie (onLine hält sie nicht fest)
          i = stop + 1;
          continue;
        }
        if (!skip && !tooLong) {
          if (partLen + stop - i > maxLine) { tooLong = true; parts = []; partLen = 0; }
          else { parts.push(Buffer.from(buf.subarray(i, stop))); partLen += stop - i; }
        }
        if (stop === n) break;
        emit(pos + stop + 1);
        i = stop + 1;
      }
      pos += n;
    }
    if (partLen > 0 || tooLong) emit(pos);
    return { size, cut };
  } finally { closeSync(fd); }
}
