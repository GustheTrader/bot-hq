/**
 * Reads pasted or dropped .env text. Pure, and shared with the web app (@shared/lib/dotenv), so the names a person
 * sees before saving are exactly the ones the server saves.
 *
 * Understands `export NAME=`, comments, 'literal' and "escaped" values, and quoted values over several lines (a PEM
 * key). `$OTHER` is kept as written: filling it in could save something other than what the person pasted.
 */
export const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_.-]{1,79}$/;
export const MAX_ENV_TEXT = 256 * 1024;
export const MAX_ENV_ENTRIES = 200;

export interface EnvEntry { name: string; value: string }
/** A line that was not saved. Carries the line number and the reason, never the text, which may be a secret. */
export interface EnvSkip { line: number; name: string | null; reason: string }

/**
 * Does a line inside an open quote look like the next key? Then the quote before it was left open by mistake. The `=`
 * must have a value after it: the last line of a PEM key is base64 and may end in `=` or `==`.
 */
const NEXT_KEY = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=(?!=?["']?\s*$)/;

export function parseDotenv(text: string): { entries: EnvEntry[]; skipped: EnvSkip[] } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const found = new Map<string, string>();
  const skipped: EnvSkip[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const m = /^\s*(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(raw);
    if (!m) { skipped.push({ line, name: null, reason: 'not a NAME=value line' }); continue; }
    const name = m[1];
    let value = m[2].trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      const closing = (s: string) => {
        for (let k = 0; k < s.length; k++) {
          if (quote === '"' && s[k] === '\\') { k++; continue; }
          if (s[k] === quote) return k;
        }
        return -1;
      };
      let body = value.slice(1);
      let end = closing(body);
      let last = i;
      while (end < 0 && last + 1 < lines.length && !NEXT_KEY.test(lines[last + 1])) { body += `\n${lines[++last]}`; end = closing(body); }
      // Never closed, or text follows the closing quote: leave the lines after it alone, so one stray quote
      // cannot swallow another line's secret into this one.
      if (end < 0 || !/^\s*(#.*)?$/.test(body.slice(end + 1).split('\n')[0])) { skipped.push({ line, name: SECRET_NAME.test(name) ? name : null, reason: 'its quotes do not match up' }); continue; }
      i = last;
      value = body.slice(0, end);
      if (quote === '"') value = value.replace(/\\([nrt"\\$])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);
    } else {
      value = value.replace(/(^|\s)#.*$/, '').trim();
    }
    if (!SECRET_NAME.test(name)) { skipped.push({ line, name: null, reason: 'the name is not a valid variable name' }); continue; }
    if (!value) { skipped.push({ line, name, reason: 'no value' }); continue; }
    found.set(name, value); // the last one wins, as in a shell
  }
  return { entries: [...found].map(([name, value]) => ({ name, value })), skipped };
}

/** Is this file one that holds keys, by its name (.env, .env.local, cloudflare-setup.env)? */
export const isEnvFile = (name: string) => /^\.env(\.|$)|\.env$/i.test(name) && !/\.(example|sample|template)$/i.test(name);
