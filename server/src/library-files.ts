import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.js';
import { box, boxFor } from './box.js';
import { ensureComputer } from './computer.js';
import { perAccountBoxes } from './boxes.js';
import { engineSandboxed } from './engine.js';
import { sandboxUid } from './sandbox.js';
import { newId } from './lib/ids.js';

/**
 * Saving a new file into a bot's Library (<files>/<botId>/<folder>/<name>), for uploads and research reports.
 *
 * The bot (sandboxed or not) can write its own Library, so nothing it planted there is followed: the folder must be
 * a real folder inside the Library, each file is created new (never replacing one), with " (2)", " (3)"… added when
 * the name is taken, and on this computer the kernel is asked where the open file really is before a byte is written.
 */

export const LIB_ROOT = env.onBox.files;

export class LibraryWriteError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 409) { super(message); }
}

const NOT_PLAIN = 'The Library’s folder is not a plain folder.';

/** A file name safe to save: its last part only, no control characters or leading dots. Null when nothing is left. */
export function libraryName(raw: string): string | null {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const name = base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').trim().slice(0, 180);
  return name && name !== '.' && name !== '..' ? name : null;
}

/**
 * Where an open file really is. Linux's kernel is asked. Elsewhere (a laptop on Windows or macOS) there is no /proc:
 * the path is resolved through every link, and counts only if it leads to this same open file.
 */
function openedAt(fd: number, file: string): string {
  if (process.platform === 'linux') return fs.readlinkSync(`/proc/self/fd/${fd}`);
  const real = fs.realpathSync(file);
  const open = fs.fstatSync(fd, { bigint: true }), there = fs.lstatSync(real, { bigint: true });
  return open.ino === there.ino && open.dev === there.dev ? real : '';
}

const FOLDER = /^[a-z][a-z0-9-]{0,30}$/;

/** Save `buf` as a new file; returns the path inside the Library it was saved as (e.g. "uploads/notes (2).txt"). */
export async function saveToLibrary(bot: { id: string; user_id: string }, folder: string, rawName: string, buf: Buffer): Promise<string> {
  if (!FOLDER.test(folder)) throw new LibraryWriteError('bad folder', 400);
  const name = libraryName(rawName);
  if (!name) throw new LibraryWriteError('bad file name', 400);
  const root = `${LIB_ROOT}/${bot.id}`;
  const dot = name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length;
  const stem = name.slice(0, dot), ext = name.slice(dot);
  const numbered = (n: number) => (n === 1 ? name : `${stem} (${n})${ext}`);

  if (!box.local) {
    if (perAccountBoxes()) await ensureComputer(bot.user_id);
    const mine = boxFor(bot.user_id);
    const q = mine.quote;
    // Sent to a private temp file first, then copied in on the box with noclobber, after checking the folder.
    const tmp = `/tmp/bothq-lib-${newId('up')}`;
    await mine.writeFile(tmp, buf, '0600');
    const script = [
      `t=${q(tmp)}; trap 'rm -f -- "$t"' EXIT`,
      `mkdir -p -- ${q(root)} && r=$(realpath -e -- ${q(root)}) || exit 3`,
      `d="$r/${folder}"; [ -e "$d" ] || mkdir -- "$d" 2>/dev/null`,
      `case "$r" in ${q(LIB_ROOT)}/*) ;; *) echo NOTPLAIN; exit 4;; esac`,
      `[ -d "$d" ] && [ ! -L "$d" ] && [ "$(realpath -e -- "$d")" = "$d" ] || { echo NOTPLAIN; exit 4; }`,
      // From here the folder is held as the working directory, so a later swap of the path cannot redirect the write.
      `cd -P -- "$d" && [ "$(pwd -P)" = "$d" ] || { echo NOTPLAIN; exit 4; }`,
      `set -C; n=1; while [ $n -lt 100 ]; do`,
      `  if [ $n -eq 1 ]; then f=${q(name)}; else f=${q(stem)}" ($n)"${q(ext)}; fi`,
      `  if cat -- "$t" 2>/dev/null > "./$f"; then chmod 0644 -- "./$f"; printf 'SAVED:%s' "$f"; exit 0; fi`,
      `  n=$((n+1)); done; echo TOOMANY; exit 5`,
    ].join('\n');
    const r = await mine.bash(script, 60);
    if (r.output.includes('NOTPLAIN')) throw new LibraryWriteError(NOT_PLAIN);
    if (r.output.includes('TOOMANY')) throw new LibraryWriteError(`Too many files named ${name}.`);
    const m = /SAVED:(.*)$/s.exec(r.output);
    if (r.exit_code !== 0 || !m) throw new Error(`could not save ${name}: ${r.output.slice(0, 200)}`);
    return `${folder}/${m[1]}`;
  }

  fs.mkdirSync(root, { recursive: true });
  const dir = `${root}/${folder}`;
  try { fs.mkdirSync(dir); } catch (e: any) { if (e?.code !== 'EEXIST') throw e; }
  const st = fs.lstatSync(dir);
  const realRoot = fs.realpathSync(root);
  if (realRoot !== path.join(fs.realpathSync(LIB_ROOT), bot.id)) throw new LibraryWriteError(NOT_PLAIN);
  const realDir = path.join(realRoot, folder);
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== realDir) throw new LibraryWriteError(NOT_PLAIN);
  const uid = engineSandboxed(bot.id) ? sandboxUid(bot.user_id) : null;
  if (uid !== null) {
    // Through a handle opened without following links, and only if it is still the folder checked above.
    const dfd = fs.openSync(realDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (fs.readlinkSync(`/proc/self/fd/${dfd}`) !== realDir) throw new LibraryWriteError(NOT_PLAIN);
      fs.fchownSync(dfd, uid, uid);
    } finally { fs.closeSync(dfd); }
  }
  let fd: number | null = null;
  let chosen = name;
  for (let n = 1; n < 100 && fd === null; n++) {
    chosen = numbered(n);
    try { fd = fs.openSync(path.join(realDir, chosen), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644); }
    catch (e: any) { if (e?.code !== 'EEXIST') throw e; }
  }
  if (fd === null) throw new LibraryWriteError(`Too many files named ${name}.`);
  try {
    // The folder could have been swapped for a link after the check above, and O_NOFOLLOW guards only the last part
    // of the path. If the open file is not in the Library's folder, the empty file just made (O_EXCL, so nothing was
    // replaced) is removed and nothing is written.
    const where = openedAt(fd, path.join(realDir, chosen));
    if (where !== path.join(realDir, chosen)) {
      try { fs.unlinkSync(where); } catch { /* already gone */ }
      throw new LibraryWriteError(NOT_PLAIN);
    }
    fs.writeFileSync(fd, buf);
    if (uid !== null) fs.fchownSync(fd, uid, uid);
  } finally { fs.closeSync(fd); }
  return `${folder}/${chosen}`;
}
