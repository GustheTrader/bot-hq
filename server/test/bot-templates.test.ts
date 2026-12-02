import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATES, TemplateError, planFromTemplate, publicTemplates, repoName } from '../src/bot-templates.js';

const answers = { repo: 'acme/shop', area: 'the checkout flow' };

test('software factory makes a Claude Code bot with its instructions and a weekday routine', () => {
  const plan = planFromTemplate('software-factory', answers, { timezone: 'America/New_York' });
  assert.equal(plan.harness, 'claude-code');
  assert.equal(plan.bot.name, 'Software Factory');
  assert.match(plan.bot.description, /acme\/shop/);
  assert.match(plan.bot.instructions, /the checkout flow/);
  assert.match(plan.bot.instructions, /--label software-factory/);
  assert.match(plan.bot.instructions, /at most 5 of your pull requests/);
  assert.equal(plan.routine.schedule, '0 9 * * 1-5');
  assert.equal(plan.routine.timezone, 'America/New_York');
  assert.match(plan.routine.prompt, /acme\/shop/);
});

test('a name, open-PR limit and schedule given by the person win over the defaults', () => {
  const plan = planFromTemplate('software-factory', { ...answers, maxOpen: '3', schedule: '30 7 * * 1' }, { name: 'Forge' });
  assert.equal(plan.bot.name, 'Forge');
  assert.match(plan.bot.instructions, /at most 3 of your pull requests/);
  assert.equal(plan.routine.schedule, '30 7 * * 1');
  assert.equal(plan.routine.timezone, 'UTC');
});

test('bad answers are refused with a message the person can act on', () => {
  assert.throws(() => planFromTemplate('nope', answers), TemplateError);
  assert.throws(() => planFromTemplate('software-factory', { area: 'x' }), /Repository is required/);
  assert.throws(() => planFromTemplate('software-factory', { ...answers, repo: 'not a repo' }), /owner\/name/);
  assert.throws(() => planFromTemplate('software-factory', { ...answers, maxOpen: '0' }), /1 to 20/);
  assert.throws(() => planFromTemplate('software-factory', { ...answers, schedule: 'every day' }), /schedule is not valid/);
});

test('the browser gets the template without its functions', () => {
  const [pub] = publicTemplates();
  assert.equal(pub.id, TEMPLATES[0].id);
  assert.equal(JSON.stringify(pub).includes('"instructions"'), false);
  assert.equal(typeof (pub as any).routine, 'undefined');
});

const home = { company: 'Sierra Home Pros', areas: 'Reno–Sparks, Carson City, Lake Tahoe' };
const BF = { available: new Set(['buildflow'] as const) };

test('every Home Service template makes a Claude Code bot that works through Build-flow and never contacts customers', () => {
  for (const id of ['home-dispatch-lead', 'home-margin-watch', 'home-lead-follow-up', 'home-maintenance-plans']) {
    const plan = planFromTemplate(id, home, BF);
    assert.equal(plan.harness, 'claude-code', id);
    assert.match(plan.bot.instructions, /Sierra Home Pros/, id);
    assert.match(plan.bot.instructions, /buildflow_jobs/, id);
    assert.match(plan.bot.instructions, /never contact homeowners/, id);
    assert.match(plan.routine.prompt, /Sierra Home Pros/, id);
  }
  assert.equal(planFromTemplate('home-dispatch-lead', home, BF).routine.schedule, '30 6 * * 1-5');
  assert.match(planFromTemplate('home-margin-watch', { ...home, target: '35' }, BF).bot.instructions, /below 35%/);
  assert.match(planFromTemplate('home-lead-follow-up', { ...home, staleDays: '3' }, BF).bot.instructions, /in 3 days or more/);
});

test('Home Service answers are checked', () => {
  assert.throws(() => planFromTemplate('home-dispatch-lead', { areas: 'Reno' }, BF), /Business name is required/);
  assert.throws(() => planFromTemplate('home-margin-watch', { ...home, target: '150' }, BF), /1 to 99/);
  assert.throws(() => planFromTemplate('home-lead-follow-up', { ...home, staleDays: '1.5' }, BF), /1 to 60/);
  const pub = publicTemplates().find((t) => t.id === 'home-lead-follow-up')!;
  assert.equal(pub.category, 'Home Service');
  assert.equal(typeof (pub as any).validate, 'undefined');
});

test('templates come in two kinds: technical roles in a repo, and domain roles for a business', () => {
  const kinds = new Map(publicTemplates().map((t) => [t.id, t.kind]));
  for (const id of ['software-factory', 'product-engineer', 'qa-engineer', 'code-reaper', 'latency-optimizer', 'code-health', 'technical-writer', 'migration-engineer']) {
    assert.equal(kinds.get(id), 'technical', id);
    const plan = planFromTemplate(id, { repo: 'acme/shop', area: 'checkout', goal: 'move to TypeScript' });
    assert.equal(plan.harness, 'claude-code', id);
    assert.match(plan.bot.instructions, /acme\/shop/, id);
    assert.match(plan.bot.instructions, /never merge/i, id);
    assert.throws(() => planFromTemplate(id, { repo: 'nope', area: 'x', goal: 'y' }), /owner\/name/, id);
  }
  for (const id of ['home-dispatch-lead', 'home-margin-watch', 'home-lead-follow-up', 'home-maintenance-plans']) assert.equal(kinds.get(id), 'domain', id);
  assert.equal(new Set(publicTemplates().map((t) => t.id)).size, TEMPLATES.length, 'ids are unique');
  assert.throws(() => planFromTemplate('migration-engineer', { repo: 'acme/shop' }), /The migration is required/);
  assert.match(planFromTemplate('product-engineer', { repo: 'acme/shop' }).bot.instructions, /labelled `bot:product`/);
});

test('a template that needs Build-flow is refused, and shown as missing it, until Build-flow is connected', () => {
  assert.throws(() => planFromTemplate('home-dispatch-lead', home), /needs Build-flow connected/);
  assert.deepEqual(publicTemplates().find((t) => t.id === 'home-dispatch-lead')!.missing, ['Build-flow']);
  assert.deepEqual(publicTemplates(BF.available).find((t) => t.id === 'home-dispatch-lead')!.missing, []);
  assert.deepEqual(publicTemplates().find((t) => t.id === 'software-factory')!.missing, []);
  assert.match(planFromTemplate('software-factory', { repo: 'acme/shop', area: 'x' }).bot.instructions, /bot\/software-factory\//);
});

test('the repository can be pasted as a GitHub link; it is stored as owner/name', () => {
  for (const pasted of [
    'pranay123-stack/jeff-grok-bot',
    'https://github.com/pranay123-stack/jeff-grok-bot',
    'https://github.com/pranay123-stack/jeff-grok-bot/',
    'https://github.com/pranay123-stack/jeff-grok-bot.git',
    'github.com/pranay123-stack/jeff-grok-bot/tree/main/server',
    'https://www.github.com/pranay123-stack/jeff-grok-bot?tab=readme',
    'git@github.com:pranay123-stack/jeff-grok-bot.git',
    '  pranay123-stack/jeff-grok-bot  ',
  ]) assert.equal(repoName(pasted), 'pranay123-stack/jeff-grok-bot', pasted);
  for (const bad of ['', 'not a repo', 'https://github.com/only-owner', 'https://gitlab.com/a/b']) assert.equal(repoName(bad), null, bad);
  const plan = planFromTemplate('software-factory', { repo: 'https://github.com/acme/shop.git', area: 'checkout' });
  assert.match(plan.bot.instructions, /repository acme\/shop\./);
  assert.match(planFromTemplate('product-engineer', { repo: 'https://github.com/acme/shop' }).bot.description, /acme\/shop/);
});
