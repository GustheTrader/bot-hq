/** Reading a plan from a sign-in file, without passing on anything token-like (subscriptions.ts, user-models.ts). */

/** The claims of a JWT, without checking its signature (it is our own file; we only read the plan from it). */
export function claims(jwt: unknown): any {
  if (typeof jwt !== 'string') return null;
  try { return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')); } catch { return null; }
}

const PLAN_NAMES: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', max: 'Max', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
/** A known plan by name; anything else only if it is a short plain word, so nothing token-like is ever passed on. */
export function planName(p: unknown): string | null {
  if (typeof p !== 'string' || !p) return null;
  const key = p.toLowerCase();
  // Own keys only: 'constructor' or '__proto__' must not reach Object.prototype.
  const known = Object.prototype.hasOwnProperty.call(PLAN_NAMES, key) ? PLAN_NAMES[key] : undefined;
  if (known) return known;
  return /^[a-z][a-z0-9_-]{0,23}$/i.test(p) ? p.charAt(0).toUpperCase() + p.slice(1).replace(/[_-]+/g, ' ') : null;
}
