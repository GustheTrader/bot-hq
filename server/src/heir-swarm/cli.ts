/**
 * Run one heir-finder batch. Defaults are fixtures in, a new file under data/heir-swarm out,
 * Bot HQ dispatch, and DeepSeek on Ollama Cloud. Secrets are never printed.
 */

import { runHeirSwarm } from './coordinator.js';

const report = await runHeirSwarm();
console.log(`Heir swarm (${report.runtime}): ${report.cases} cases, ${report.proposed} UNVERIFIED proposals, ${report.conflicts} conflicts, ${report.reviewQueued} review cards, ${report.deferred} deferred, ${report.failed} failed.`);
console.log(`Output: ${report.outputPath}`);
