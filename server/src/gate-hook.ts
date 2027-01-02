import crypto from 'node:crypto';
import path from 'node:path';
import { askGate, gateApproval, onGateAnswer, useApproval, waitForGate, type Trigger } from './agent/loop.js';
import { ownsComputer } from './computer-owner.js';
import { LIB_ROOT } from './harness.js';
import { HELD, gateRow, holdStep, ownFiles, runningJob } from './job-gate.js';
import { judge, type Step, type Verdict } from './job-rules.js';
import { audit, content } from './lib/telemetry.js';
import { getBotRow } from './store.js';

/**
 * What the gate answers a Hermes bot of the computer's owner about each command and file it is about to touch
 * (gate-hook-files.ts puts the hook there). `{}` lets it go ahead.
 *
 * Hermes gives a hook at most five minutes. A question still open by then blocks the command for now; a later yes is
 * kept for that exact command for a day, and the bot is told so it can run it again.
 */

/** Under Hermes' own limit, so the bot reads our reason rather than a timeout. */
const HOOK_WAIT_MS = 270_000;
const no = (reason: string) => ({ decision: 'block', reason });

/** The steps in one Hermes tool call (a patch can touch several files). */
export function stepsOf(tool: string, input: any): Step[] {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  if (tool === 'terminal') return [{ tool, command: text(input?.command) || text(input?.code) }];
  if (tool === 'execute_code') return [{ tool, command: text(input?.code) }];
  if (text(input?.path)) return [{ tool, path: input.path, writes: true }];
  return [...text(input?.patch).matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => ({ tool, path: m[1].trim(), writes: true }));
}

const RANK = { allow: 0, ask: 1, block: 2 } as const;
/** The strictest verdict on any of the steps. */
export function judgeForOwner(botId: string, steps: Step[]): Verdict {
  const ctx = { mode: 'bot' as const, folder: path.join(LIB_ROOT, botId), secrets: ownFiles() };
  return steps.map((s) => judge(s, ctx)).reduce<Verdict>((a, b) => (RANK[b.verdict] > RANK[a.verdict] ? b : a), { verdict: 'allow', why: '' });
}

export async function checkHermesStep(botId: string, body: any, waitMs = HOOK_WAIT_MS): Promise<object> {
  const bot = getBotRow(botId);
  // Bots of other accounts are contained by the sandbox instead, and never get this hook.
  if (!bot || !ownsComputer(bot.user_id)) return {};
  const held = await holdStep(botId, waitMs);
  if (held !== 'go') return no(HELD[held]);

  const tool = String(body?.tool_name ?? '');
  const steps = stepsOf(tool, body?.tool_input);
  const v = judgeForOwner(botId, steps);
  if (v.verdict === 'allow') return {};
  const shown = steps.map((s) => s.command ?? s.path).join('\n');
  if (v.verdict === 'block') {
    audit({ userId: bot.user_id, botId, actor: 'system', action: 'gate.blocked', target: tool, outcome: 'denied', detail: { why: v.why, shown: content(shown) } });
    return no(`Bot HQ never allows this: ${v.why}. Do not try it another way; tell the user.`);
  }
  const jobId = runningJob(botId);
  if (jobId && gateRow(jobId)?.trusted) return {};

  const callId = crypto.createHash('sha256').update(JSON.stringify([tool, body?.tool_input ?? null])).digest('hex');
  let ap = gateApproval(botId, callId);
  // A no holds for the job it was said in; another job may ask again.
  if (ap?.status === 'denied' && ap.jobId !== jobId) { useApproval(ap.id); ap = null; }
  ap ??= askGate({ userId: bot.user_id, botId, gate: 'hook', jobId, callId, key: steps[0]?.command !== undefined ? 'gate:command' : 'gate:file', title: steps[0]?.command !== undefined ? 'run a command' : 'change a file', shown, why: v.why });
  const answer = ap.status === 'pending' ? await waitForGate(botId, ap.id, waitMs) : ap.status;
  if (answer === 'allowed') { useApproval(ap.id); return {}; }
  if (answer === 'denied') return no('The owner did not allow this. Do not try it another way: go on without it, or say what you could not do.');
  return no(`This needs the owner’s yes (${v.why}), and they have not answered yet. It was not run. Do not try it another way: finish what you can without it, say what is waiting, and end your turn. You get a message when they allow it.`);
}

/** Tells a bot that a command it gave up waiting for is allowed now. */
export function startGateHook(enqueue: (botId: string, t: Trigger) => void) {
  onGateAnswer((a) => {
    if (a.gate !== 'hook' || !a.allowed || a.heard) return;
    enqueue(a.botId, { type: 'system', text: 'The owner has now allowed the step you were waiting for (the last approval card in this chat). Run exactly that again if it is still needed, finish the work, and tell them how it went.' });
  });
}
