import crypto from 'node:crypto';
import { db, now } from './db.js';

/**
 * Email and password sign-in, beside Google. Only an address the owner gave a password on the computer can sign in
 * this way (set-password below, run there), so it opens nothing to strangers. Passwords are kept as scrypt hashes,
 * never as they were typed, and a run of wrong guesses locks that address and that network address for a while.
 *
 *   cd server && npx tsx --env-file=../.env src/password-login.ts set you@example.com     (asks for the password)
 *   cd server && npx tsx --env-file=../.env src/password-login.ts remove you@example.com
 */
db.exec(`CREATE TABLE IF NOT EXISTS password_logins (
  email TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`);

const N = 32768, R = 8, P = 1, KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;
export const MIN_PASSWORD = 10;

const norm = (email: string) => email.trim().toLowerCase();

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export function checkHash(password: string, stored: string): boolean {
  const [kind, n, r, p, salt, key] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !key) return false;
  const want = Buffer.from(key, 'base64url');
  const got = crypto.scryptSync(password, Buffer.from(salt, 'base64url'), want.length, { N: +n, r: +r, p: +p, maxmem: MAXMEM });
  return crypto.timingSafeEqual(got, want);
}

export function setPassword(email: string, password: string) {
  if (!email.includes('@')) throw new Error('An email address is needed.');
  if (password.length < MIN_PASSWORD) throw new Error(`A password needs at least ${MIN_PASSWORD} characters.`);
  db.prepare('INSERT INTO password_logins(email,hash,updated_at) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET hash=excluded.hash, updated_at=excluded.updated_at')
    .run(norm(email), hashPassword(password), now());
}

export const removePassword = (email: string) => db.prepare('DELETE FROM password_logins WHERE email=?').run(norm(email)).changes > 0;

/** Whether the sign-in screen offers email and password (some address has one). */
export const passwordLoginOn = () => !!db.prepare('SELECT 1 FROM password_logins LIMIT 1').get();

// Wrong guesses, per address and per network address: after LIMIT in WINDOW, wait out the window.
const LIMIT = 5, WINDOW_MS = 15 * 60_000;
const misses = new Map<string, number[]>();
const recent = (k: string) => (misses.get(k) ?? []).filter((t) => t > Date.now() - WINDOW_MS);
export const resetPasswordLimits = () => misses.clear();

const DUMMY = hashPassword(crypto.randomBytes(12).toString('hex'));

export type PasswordCheck = { ok: true; email: string } | { ok: false; status: 401 | 429; error: string };

/** Checks an email and password. The same answer for an unknown address and a wrong password, so neither is told apart. */
export function checkPassword(email: string, password: string, ip: string): PasswordCheck {
  const e = norm(email ?? '');
  const keys = [`e:${e}`, `ip:${ip}`];
  if (keys.some((k) => recent(k).length >= LIMIT)) return { ok: false, status: 429, error: 'Too many tries. Wait 15 minutes and try again.' };
  const row = db.prepare('SELECT hash FROM password_logins WHERE email=?').get(e) as { hash: string } | undefined;
  // An unknown address still pays for one hash, so the answer takes as long as a wrong password.
  const good = typeof password === 'string' && password.length > 0 && password.length <= 1024
    && (row ? checkHash(password, row.hash) : (checkHash(password, DUMMY), false));
  if (good) { misses.delete(`e:${e}`); return { ok: true, email: e }; }
  for (const k of keys) misses.set(k, [...recent(k), Date.now()]);
  return { ok: false, status: 401, error: 'That email and password don’t match.' };
}

/** Reads a line without showing it (the terminal's echo off), for the password. */
async function askHidden(prompt: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    // Piped in (e.g. from a password manager): the first line.
    let all = '';
    for await (const chunk of stdin) all += chunk;
    return all.split(/\r?\n/)[0];
  }
  stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let s = '';
    const on = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { done(); resolve(s); return; }
        if (c === '\u0003') { done(); reject(new Error('Cancelled.')); return; }
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1);
        else s += c;
      }
    };
    const done = () => { stdin.off('data', on); stdin.setRawMode(false); stdin.pause(); stdout.write('\n'); };
    stdin.on('data', on);
  });
}

if (process.argv[1]?.endsWith('password-login.ts') || process.argv[1]?.endsWith('password-login.js')) {
  const [cmd, email] = process.argv.slice(2);
  try {
    if (cmd === 'set' && email) {
      const a = await askHidden(`New password for ${email}: `);
      if (process.stdin.isTTY && a !== await askHidden('Again: ')) throw new Error('The two passwords differ.');
      setPassword(email, a);
      console.log(`Saved. ${email} can now sign in with email and password.`);
    } else if (cmd === 'remove' && email) {
      console.log(removePassword(email) ? `Removed the password for ${email}.` : `${email} had no password.`);
    } else {
      console.log('usage: password-login.ts set <email> | remove <email>');
      process.exitCode = 2;
    }
  } catch (e: any) { console.error(e?.message ?? e); process.exitCode = 1; }
}
