/**
 * Settings → Skills groups the library into categories. Every skill on the live computer (Zo, Hermes and Anthropic,
 * listed 2026-12-17) must land in a real group, the same skill from two sources must land in the same one,
 * and a skill pack's unknown skill must still be placed by its words.
 *
 * Run: npm test -w web   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { categoryOf, groupSkills, SKILL_CATEGORIES } from '../src/lib/skillCategories';

/** `<source>:<path>` of every skill in the live library; `=<name>` where the SKILL.md names it unlike its folder. */
const LIVE = `
anthropic:academy-guide anthropic:algorithmic-art anthropic:brand-guidelines anthropic:canvas-design anthropic:claude-api
anthropic:discernment-nudge anthropic:docx anthropic:frontend-design anthropic:internal-comms anthropic:mcp-builder anthropic:pdf
anthropic:pptx anthropic:skill-creator anthropic:slack-gif-creator anthropic:theme-factory anthropic:web-artifacts-builder
anthropic:webapp-testing anthropic:xlsx
hermes:apple/apple-notes hermes:apple/apple-reminders hermes:apple/findmy hermes:apple/imessage
hermes:autonomous-ai-agents/claude-code hermes:autonomous-ai-agents/codex hermes:autonomous-ai-agents/computer-use
hermes:autonomous-ai-agents/hermes-agent hermes:autonomous-ai-agents/hermes-memory-stack hermes:autonomous-ai-agents/opencode
hermes:creative/architecture-diagram hermes:creative/ascii-video hermes:creative/baoyu-infographic hermes:creative/claude-design
hermes:creative/design-md hermes:creative/humanizer hermes:creative/manim-video hermes:creative/p5js
hermes:creative/popular-web-designs hermes:creative/songwriting-and-ai-music
hermes:devops/graphify hermes:devops/honcho-selfhost hermes:devops/sdlc-review hermes:devops/zo-app-deploy hermes:devops/zo-host-services
hermes:email/email-inbox-triage hermes:email/himalaya
hermes:media/gif-search hermes:media/songsee hermes:media/youtube-content
hermes:note-taking/obsidian
hermes:productivity/airtable hermes:productivity/box hermes:productivity/document-to-action-items hermes:productivity/docx
hermes:productivity/google-workspace hermes:productivity/maps hermes:productivity/meeting-action-items
hermes:productivity/microsoft-office hermes:productivity/notion hermes:productivity/powerpoint
hermes:productivity/product-price-monitor hermes:productivity/teams-meeting-pipeline hermes:productivity/weekly-review-planning
hermes:productivity/xlsx
hermes:research/arxiv hermes:research/competitor-news-monitor hermes:research/grounded-citations hermes:research/llm-wiki
hermes:social-media/xurl
hermes:software-development/codebase-inspection hermes:software-development/dogfood
hermes:software-development/hermes-agent-skill-authoring hermes:software-development/inspecting-hermes-desktop-dom
hermes:software-development/integration-api-hardening hermes:software-development/node-inspect-debugger
hermes:software-development/python-debugpy hermes:software-development/requesting-code-review
hermes:software-development/review-swarm hermes:software-development/simplify-code hermes:software-development/spike
hermes:software-development/systematic-debugging hermes:software-development/test-driven-development
hermes:web/blocked-page-recovery
zo:ab-test-setup zo:alpha-gen-guardrails zo:analytics-tracking zo:brainstorming zo:claude-code-window-primer zo:context7
zo:zo-create-slidedeck=create-slidedeck zo:zo-extract-text-from-image=extract-text-from-image zo:frontend-design zo:github zo:zo-grafana-setup=grafana-setup zo:graphify zo:handoff zo:lead-hotpath
zo:market-research zo:mcp-builder zo:zo-okx-cex-market=okx-cex-market zo:zo-organize-workspace=organize-workspace zo:pdf zo:zo-pdf-to-markdown=pdf-to-markdown zo:racing-bet-math
zo:zo-research-topic=research-topic zo:sec-edgar zo:self-improvement zo:seo-data zo:skill-creator zo:supermemory zo:vapi zo:web-scraper
zo:webapp-testing zo:zo-dataset-creator zo:zo-space
`.split(/\s+/).filter(Boolean);

/** A skill as the library lists it, with no description: the live ones must be placed without reading one. */
const skill = (entry: string, description = '') => {
  const [id, named] = entry.split('=');
  const parts = id.slice(id.indexOf(':') + 1).split('/');
  return { id, name: named ?? parts[parts.length - 1], description, category: parts.slice(0, -1).join('/') };
};

test('the live library has 114 skills', () => assert.equal(LIVE.length, 114));

test('every live skill lands in a real group, not Other', () => {
  const other = LIVE.filter((id) => categoryOf(skill(id)) === 'other');
  assert.deepEqual(other, []);
});

test('a skill offered by two sources lands in one group', () => {
  const byName = new Map<string, Set<string>>();
  for (const id of LIVE) {
    const s = skill(id);
    const set = byName.get(s.name) ?? new Set();
    set.add(categoryOf(s));
    byName.set(s.name, set);
  }
  const split = [...byName].filter(([, cats]) => cats.size > 1).map(([name]) => name);
  assert.deepEqual(split, []);
});

test('known skills go where a person would look for them', () => {
  const cases: [string, string][] = [
    ['zo:pdf', 'docs'], ['hermes:productivity/xlsx', 'docs'], ['anthropic:canvas-design', 'design'],
    ['hermes:autonomous-ai-agents/codex', 'code'], ['hermes:devops/graphify', 'code'], ['hermes:devops/zo-app-deploy', 'ops'],
    ['hermes:research/arxiv', 'research'], ['hermes:research/competitor-news-monitor', 'growth'], ['hermes:apple/imessage', 'comms'],
    ['zo:sec-edgar', 'finance'], ['hermes:productivity/product-price-monitor', 'finance'], ['zo:supermemory', 'agents'],
    ['hermes:note-taking/obsidian', 'work'],
  ];
  for (const [id, want] of cases) assert.equal(categoryOf(skill(id)), want, id);
});

test('a skill whose folder differs from its name is placed by its name', () => {
  // Zo keeps some skills in `zo-<name>` folders.
  assert.equal(categoryOf(skill('zo:zo-okx-cex-market=okx-cex-market')), 'finance');
  assert.equal(categoryOf(skill('zo:zo-pdf-to-markdown=pdf-to-markdown')), 'docs');
});

test('an unknown skill from a pack is placed by its words, else Other', () => {
  assert.equal(categoryOf(skill('acme:quarterly-close', 'Reconcile invoices and budgets for the month end.')), 'finance');
  assert.equal(categoryOf(skill('acme:release-train', 'Deploy the app to staging, then production.')), 'ops');
  assert.equal(categoryOf(skill('acme:mystery', 'Does something unusual.')), 'other');
  // A word inside a longer one does not count: "artist" is not "art".
  assert.equal(categoryOf(skill('acme:artist-bio', 'Look up an artist.')), 'other');
});

test('groups follow the page order, skip empty ones and keep the skills in order', () => {
  const groups = groupSkills([skill('zo:supermemory'), skill('zo:pdf'), skill('anthropic:pdf'), skill('acme:mystery')]);
  assert.deepEqual(groups.map((g) => g.category.key), ['docs', 'agents', 'other']);
  assert.deepEqual(groups[0].skills.map((s) => s.id), ['zo:pdf', 'anthropic:pdf']);
});

test('every category has a title and a subtitle', () => {
  for (const c of SKILL_CATEGORIES) assert.ok(c.title && c.subtitle.length > 10, c.key);
  assert.equal(new Set(SKILL_CATEGORIES.map((c) => c.key)).size, SKILL_CATEGORIES.length);
});
