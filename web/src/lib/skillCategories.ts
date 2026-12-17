import type { LibrarySkill } from '@shared/types';

/**
 * Settings → Skills groups the library into a few plain-language categories, each with a one-line subtitle.
 *
 * The library's own `category` is only a folder name, and only Hermes skills have one (Zo and Anthropic skills
 * sit at the top of their folder), so most skills would land in no group. A skill's category is worked out here
 * instead, first match wins:
 *   1. its folder name, for skills we know (BY_NAME), so the same skill from two sources lands in one place;
 *   2. its Hermes folder (BY_FOLDER);
 *   3. words in its name and description (KEYWORDS), so a skill pack's skills still find a sensible group;
 *   4. otherwise "Other".
 */

export type SkillCategoryKey =
  | 'docs' | 'design' | 'code' | 'ops' | 'research' | 'work' | 'comms' | 'growth' | 'finance' | 'agents' | 'other';

export interface SkillCategory { key: SkillCategoryKey; title: string; subtitle: string }

/** In the order the page shows them. */
export const SKILL_CATEGORIES: readonly SkillCategory[] = [
  { key: 'docs', title: 'Documents & files', subtitle: 'Word, Excel, PowerPoint and PDF files, scanned pages and tidy folders.' },
  { key: 'design', title: 'Design & creative', subtitle: 'Visual design, art, diagrams, video, music and writing with a human voice.' },
  { key: 'code', title: 'Coding', subtitle: 'Write, review, test and debug code, or hand the work to a coding agent.' },
  { key: 'ops', title: 'Servers & deploys', subtitle: 'Run, host, deploy and monitor apps and services on the computer.' },
  { key: 'research', title: 'Research & the web', subtitle: 'Search, read and scrape the web, papers and data, with sources cited.' },
  { key: 'work', title: 'Productivity', subtitle: 'Notes, meetings, plans and the work apps you use every day.' },
  { key: 'comms', title: 'Email & messaging', subtitle: 'Inboxes, texts, team updates, social posts and phone calls.' },
  { key: 'growth', title: 'Marketing & growth', subtitle: 'Analytics, SEO, A/B tests, leads and watching competitors.' },
  { key: 'finance', title: 'Finance & markets', subtitle: 'Market data, company filings, trading ideas, prices and wager math.' },
  { key: 'agents', title: 'Agents & memory', subtitle: 'How bots remember, improve themselves and learn new skills.' },
  { key: 'other', title: 'Other', subtitle: 'Skills that do not fit a group yet.' },
];

const BY_KEY = new Map(SKILL_CATEGORIES.map((c) => [c.key, c]));
export const skillCategory = (key: SkillCategoryKey): SkillCategory => BY_KEY.get(key)!;

/** Skills we know by their folder name, from any source. */
const BY_NAME: Record<string, SkillCategoryKey> = {
  // Documents & files
  docx: 'docs', xlsx: 'docs', pptx: 'docs', pdf: 'docs', 'pdf-to-markdown': 'docs', 'extract-text-from-image': 'docs',
  'microsoft-office': 'docs', powerpoint: 'docs', box: 'docs', 'organize-workspace': 'docs', 'zo-dataset-creator': 'docs',
  // Design & creative
  'algorithmic-art': 'design', 'canvas-design': 'design', 'brand-guidelines': 'design', 'theme-factory': 'design',
  'frontend-design': 'design', 'web-artifacts-builder': 'design', 'slack-gif-creator': 'design', 'create-slidedeck': 'design',
  brainstorming: 'design',
  // Coding
  'claude-code': 'code', codex: 'code', opencode: 'code', github: 'code', context7: 'code', 'webapp-testing': 'code',
  'mcp-builder': 'code', 'claude-api': 'code', graphify: 'code', 'sdlc-review': 'code', 'inspecting-hermes-desktop-dom': 'code',
  // Servers & deploys
  'grafana-setup': 'ops', 'zo-space': 'ops',
  // Research & the web
  'research-topic': 'research', 'web-scraper': 'research', 'market-research': 'research', 'youtube-content': 'research',
  // Email & messaging
  imessage: 'comms', 'internal-comms': 'comms', vapi: 'comms', xurl: 'comms',
  // Marketing & growth
  'ab-test-setup': 'growth', 'analytics-tracking': 'growth', 'seo-data': 'growth', 'competitor-news-monitor': 'growth',
  'lead-hotpath': 'growth',
  // Finance & markets
  'alpha-gen-guardrails': 'finance', 'okx-cex-market': 'finance', 'sec-edgar': 'finance', 'racing-bet-math': 'finance',
  'product-price-monitor': 'finance',
  // Agents & memory
  supermemory: 'agents', 'self-improvement': 'agents', 'claude-code-window-primer': 'agents', 'skill-creator': 'agents',
  'hermes-agent-skill-authoring': 'agents', handoff: 'agents', 'discernment-nudge': 'agents', 'academy-guide': 'agents',
  'llm-wiki': 'agents',
};

/** Hermes's top-level skill folders, including ones not installed today. */
const BY_FOLDER: Record<string, SkillCategoryKey> = {
  apple: 'work', 'autonomous-ai-agents': 'agents', creative: 'design', devops: 'ops', email: 'comms', media: 'design',
  'note-taking': 'work', productivity: 'work', research: 'research', 'social-media': 'comms', 'software-development': 'code',
  web: 'research', github: 'code', mlops: 'code', mcp: 'code', 'data-science': 'research', feeds: 'research',
  diagramming: 'design', gaming: 'design', communication: 'comms', 'smart-home': 'work', finance: 'finance', marketing: 'growth',
};

/** Checked in order against the name and description; the first that matches wins. */
const KEYWORDS: [RegExp, SkillCategoryKey][] = [
  [/\b(pdfs?|docx|xlsx|pptx|spreadsheets?|excel|word documents?|powerpoint|ocr)\b/, 'docs'],
  [/\b(seo|analytics|a\/b|marketing|leads?|campaigns?|growth)\b/, 'growth'],
  [/\b(stocks?|trading|market data|crypto|finance|financial|filings?|invoices?|budgets?)\b/, 'finance'],
  [/\b(email|inbox|slack|sms|imessage|tweets?|twitter|social media|phone calls?|discord|telegram)\b/, 'comms'],
  [/\b(deploy\w*|docker|kubernetes|devops|monitoring|grafana|infrastructure|servers?)\b/, 'ops'],
  [/\b(code|coding|debug\w*|tests?|testing|repos?|github|programming|refactor\w*|pull requests?)\b/, 'code'],
  [/\b(design|art|images?|video|music|diagrams?|brand|animations?|slides?|illustrations?)\b/, 'design'],
  [/\b(research|search|papers?|arxiv|scrap\w+|citations?|news)\b/, 'research'],
  [/\b(memory|agents?|skills?|prompts?)\b/, 'agents'],
  [/\b(notes?|calendar|meetings?|tasks?|todos?|plans?|planning|notion|reminders?)\b/, 'work'],
];

type Classifiable = Pick<LibrarySkill, 'id' | 'name' | 'description' | 'category'>;

/** The folder a skill lives in: the last part of its id (`hermes:creative/p5js` → `p5js`). */
const folderName = (s: Classifiable) => (s.id.slice(s.id.indexOf(':') + 1).split('/').pop() ?? '').toLowerCase();

export function categoryOf(skill: Classifiable): SkillCategoryKey {
  const named = BY_NAME[folderName(skill)] ?? BY_NAME[skill.name.toLowerCase()];
  if (named) return named;
  const top = skill.category.split('/')[0]?.toLowerCase();
  if (top && BY_FOLDER[top]) return BY_FOLDER[top];
  const text = `${skill.name.replace(/[-_]/g, ' ')} ${skill.description}`.toLowerCase();
  for (const [re, key] of KEYWORDS) if (re.test(text)) return key;
  return 'other';
}

export interface SkillGroup<T> { category: SkillCategory; skills: T[] }

/** The skills grouped by category, in page order, leaving out empty categories. Keeps the skills' own order within a group. */
export function groupSkills<T extends Classifiable>(skills: readonly T[]): SkillGroup<T>[] {
  const groups = new Map<SkillCategoryKey, T[]>();
  for (const s of skills) {
    const key = categoryOf(s);
    const list = groups.get(key);
    if (list) list.push(s); else groups.set(key, [s]);
  }
  return SKILL_CATEGORIES.filter((c) => groups.has(c.key)).map((c) => ({ category: c, skills: groups.get(c.key)! }));
}
