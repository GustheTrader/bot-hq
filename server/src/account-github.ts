import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { env } from './env.js';

/**
 * An account's own GitHub sign-in, kept apart from the computer's (~/.config/gh, which is its owner's). One per
 * account: Settings → Backups and the Connect GitHub step in Create New Bot use the same one, and the bots of an
 * account that does not own the computer push and open pull requests with it (harness.ts, engine.ts).
 */

const safeId = (userId: string) => {
  if (!/^[\w-]{1,64}$/.test(userId)) throw new Error('Bad account id.');
  return userId;
};
const baseDir = () => process.env.GITHUB_BACKUP_DIR || path.join(path.dirname(path.resolve(env.dbPath)), 'github-backups');

/** Everything of this account's GitHub: its gh sign-in, the backup repo. */
export const accountDir = (userId: string) => path.join(baseDir(), safeId(userId));
/** gh's config dir for this account (GH_CONFIG_DIR). */
export const accountGhDir = (userId: string) => path.join(accountDir(userId), 'gh');

/** Whether this account has signed gh in to its own GitHub (gh writes hosts.yml when it does). */
export const accountGithubConnected = (userId: string) => fs.existsSync(path.join(accountGhDir(userId), 'hosts.yml'));

/** The GitHub login last seen for this account (github-backup.ts records it), or null. */
export function accountGithubLogin(userId: string): string | null {
  try {
    const login = (db.prepare('SELECT account FROM github_backups WHERE user_id=?').get(userId) as any)?.account;
    return typeof login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(login) ? login : null;
  } catch { return null; } // no table yet: nobody has connected
}

/** Links in a home that would hand it the computer owner's identity: git, SSH and the computer's gh. */
const OWNER_IDENTITY = ['.gitconfig', '.git-credentials', '.ssh', '.config/gh'];

/**
 * Sets a home up to use this account's GitHub and nothing of the owner's: drops any link to the owner's git, SSH
 * or gh, links `.config/gh` to the account's own gh sign-in, and writes a `.gitconfig` that lets git push with it.
 * Before the account connects GitHub, gh and git in this home are simply signed out.
 */
export function useAccountGithub(home: string, userId: string): void {
  for (const rel of OWNER_IDENTITY) {
    const p = path.join(home, rel);
    try { if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p); } catch { /* not there */ }
  }
  const gh = accountGhDir(userId);
  fs.mkdirSync(gh, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, '.config'), { recursive: true, mode: 0o700 });
  const link = path.join(home, '.config', 'gh');
  if (!fs.existsSync(link)) fs.symlinkSync(gh, link);

  const login = accountGithubLogin(userId);
  const gitconfig = [
    '# Written by Bot HQ: git uses this account’s own GitHub sign-in (gh), never the computer owner’s.',
    '[credential "https://github.com"]',
    '\thelper =',
    '\thelper = !gh auth git-credential',
    ...(login ? ['[user]', `\tname = ${login}`, `\temail = ${login}@users.noreply.github.com`] : []),
    '',
  ].join('\n');
  const file = path.join(home, '.gitconfig');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== gitconfig) fs.writeFileSync(file, gitconfig, { mode: 0o600 });
}
