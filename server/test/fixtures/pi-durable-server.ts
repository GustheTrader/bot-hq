// One Bot HQ "server" for pi-durable.test.ts, in a process that test can kill: `start` begins a job, `resume` goes on
// with what is there. Prints one JSON line per thing that happened.
import '../../src/agent/subagents.js';
import { db } from '../../src/db.js';
import { startJob, startPiDurable } from '../../src/pi-durable.js';

const [mode, botId] = process.argv.slice(2);
const say = (o: object) => process.stdout.write(`@@${JSON.stringify(o)}\n`);
startPiDurable((to, t) => say({ told: to, text: (t as { text: string }).text }));
say({ up: true });
if (mode === 'start') {
  const { user_id } = db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string };
  say({ job: startJob(user_id, botId, 'Two steps', 'Do step one, then step two.').id });
}
setInterval(() => {}, 1000);
