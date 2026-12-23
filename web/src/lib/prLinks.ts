/** A GitHub pull request named in a message. The parts are checked, so `url` can only be a github.com address. */
export interface PrLink { key: string; owner: string; repo: string; number: number; url: string }

export const MAX_PR_CARDS = 3;

const FENCE = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/;
/** Stands in for code, so a message with code in it never counts as "only a link". */
const CODE = '\u0000';

/** The text without its fenced blocks and inline code. */
function withoutCode(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const m = FENCE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = m[1];
      out.push(CODE);
    } else out.push(line);
  }
  return out.join('\n').replace(/(?<!`)(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, CODE);
}

// Not inside a longer address (?next=https://github.com/...). The last group is what follows the number: /files, #issuecomment-1.
const PR_URL = /(?<![\w/=?&%#])https?:\/\/(?:www\.)?github\.com\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([\w.-]{1,100})\/pull\/([1-9]\d{0,8})(?![\w-]|\.\w)([/?#][^\s<>()[\]"'`]*)?/gi;

/**
 * The pull requests linked in a message: each once, in order, at most MAX_PR_CARDS. `only` is true when the message
 * is nothing but those links, so the cards can stand in for it; a link to one comment or tab of a pull request is
 * kept as text, since the card would lose where it points.
 */
export function findPrLinks(text: string): { links: PrLink[]; only: boolean } {
  const seen = new Map<string, PrLink>();
  let exact = true;
  const rest = withoutCode(text).replace(PR_URL, (whole, owner: string, repo: string, number: string, tail?: string) => {
    if (owner.length > 39 || repo === '.' || repo === '..') return whole;
    if (tail && tail !== '/') exact = false;
    const key = `${owner}/${repo}/${number}`.toLowerCase();
    if (!seen.has(key)) seen.set(key, { key, owner, repo, number: Number(number), url: `https://github.com/${owner}/${repo}/pull/${number}` });
    return '';
  });
  const links = [...seen.values()];
  return {
    links: links.slice(0, MAX_PR_CARDS),
    only: links.length > 0 && links.length <= MAX_PR_CARDS && exact && !rest.replace(/[\s<>]/g, ''),
  };
}
