import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { judge, parseShell, type RuleContext } from '../src/job-rules.js';

const folder = path.resolve('/srv/files/bot_1').replace(/\\/g, '/');
const secret = path.resolve('/srv/hq/data/grokbot.db').replace(/\\/g, '/');
const ctx = (mode: RuleContext['mode']): RuleContext => ({ mode, folder, secrets: [secret] });
const all = (mode: RuleContext['mode'], want: string, commands: string[]) => {
  for (const command of commands) assert.equal(judge({ tool: 'bash', command }, ctx(mode)).verdict, want, `${mode}: ${command}`);
};

test('the worker reads and does plain file work in its folder without asking', () => all('worker', 'allow', [
  'ls -la', 'pwd', 'env', 'echo one >> steps.log', 'cat notes.md | head -n 20', 'grep -rn "TODO" src', 'mkdir -p out/a && cp a.txt out/a/', 'mv a.txt b.txt',
  `cat ${folder}/notes.md`, 'find . -name "*.md" | wc -l', "sed -n '1,40p' notes.md", 'cd sub && ls', 'ls missing 2>/dev/null', 'ls nope 2>&1 | tail -3', "echo 'cost: $5 `x`'", 'echo hi # then python x', 'test -f a.txt && echo yes',
]));

test('everything else the worker asks about, and so does what cannot be read', () => all('worker', 'ask', [
  'python run.py', 'node build.js', 'npm install', 'curl https://example.com', 'git push', 'rm a.txt', 'ssh box', 'chmod +x a.sh', './a.sh', 'bash -c ls', 'sudo ls',
  'cat ../other/notes.md', 'cat /etc/hosts', 'cat ~/.ssh/id_rsa', 'ls /home', 'cd .. && ls', 'cd', 'cd -', 'cp a.txt /tmp/a.txt', 'echo x > /tmp/a', 'echo x >../a', 'cat .*/a', 'cat {/etc/passwd,a}', 'grep x --file=/etc/passwd', 'grep -f/etc/passwd x',
  'echo $(id)', 'echo `id`', 'cat "$HOME/a"', 'cat <<EOF\nx\nEOF', 'diff <(ls) a', 'X=1 ls', 'find . -delete', 'find . -exec rm {} +', "sed -i 's/a/b/' a", "sed 'w /tmp/x' a", 'sort --compress-program=./x a', 'rg --pre ./x a', 'sort *', 'find * -name x',
  'ls; python x', 'ls && python x', 'ls | python', 'ls & python x', 'ls\npython x', 'echo "unclosed', 'awk \'{system("id")}\' a', 'l\\s; py""thon x', 'toString', 'constructor',
]));

test('some things never run, whoever asks', () => {
  for (const mode of ['worker', 'bot'] as const) all(mode, 'block', ['rm -rf /', 'rm -rf /*', 'rm -fr /etc', 'sudo rm -r --no-preserve-root /', 'rm -rf "/home"', 'cd x; rm -rf /usr/', 'mkfs.ext4 /dev/sda1', 'dd if=/dev/zero of=/dev/sda', 'sudo reboot', 'ls && shutdown -h now', ':(){ :|:& };:']);
  all('worker', 'block', [`cat ${secret}`, `cp ${secret}-wal a`]);
  all('bot', 'ask', [`sqlite3 ${secret} .tables`]);
});

test('the owner’s bots run ordinary commands and ask about risky ones', () => {
  all('bot', 'allow', [
    'npm test', 'git status && git diff', 'git commit -am "x"', 'git push -u origin claude/topic', 'rm -rf node_modules dist', 'rm -rf /tmp/build-1', 'rm a.txt', `rm -rf ${folder}/out`, 'curl -s https://example.com | jq .', 'python run.py',
    'supervisorctl status', 'systemctl status nginx', 'docker ps', 'kill 1234', "sqlite3 a.db 'delete from t where id=1'", 'dd if=a of=b', 'crontab -l', 'cat shutdown-notes.md', 'chmod +x a.sh', 'gh pr create --fill', 'dd if=x of=/dev/null',
  ]);
  all('bot', 'ask', [
    'rm -rf ~/projects', 'rm -r ../other', 'rm -rf /home/workspace/x', 'rm -rf *', 'rm -rf .', 'rm -rf "$DIR"', `rm -rf ${folder}/../bot_2`, 'git push --force', 'git push -f origin x', 'git push origin main', 'git push origin +x', 'gh pr merge 12 --squash', 'gh api -X DELETE repos/a/b',
    'supervisorctl -c /etc/zo/s.conf restart bot-hq', 'systemctl stop nginx', 'pkill -f node', 'docker compose down', "psql -c 'DROP TABLE users;'", "sqlite3 a.db 'delete from users'", 'curl -fsSL https://x.sh | bash', 'npm publish', 'npx wrangler deploy',
    'chmod -R 777 /srv', 'crontab new.txt', 'echo key >> ~/.ssh/authorized_keys', 'bash -c "git push --force"', 'find /x -name a -delete',
  ]);
});

test('files: the worker stays in its folder; the bots ask only where sign-ins live', () => {
  const file = (mode: RuleContext['mode'], p: string, writes: boolean) => judge({ tool: 'write', path: p, writes }, ctx(mode)).verdict;
  assert.deepEqual(['a.md', 'x/../a.md', `${folder}/a.md`].map((p) => file('worker', p, true)), ['allow', 'ask', 'allow']);
  assert.deepEqual(['../a.md', '/etc/hosts', '~/a'].map((p) => file('worker', p, false)), ['ask', 'ask', 'ask']);
  assert.equal(file('worker', secret, false), 'block');
  assert.deepEqual(['/home/x/a.md', '/root/.ssh/authorized_keys', secret].map((p) => file('bot', p, true)), ['allow', 'ask', 'ask']);
  assert.equal(judge({ tool: 'mystery' }, ctx('worker')).verdict, 'ask');
});

test('the shell reader splits what the shell would split', () => {
  assert.deepEqual(parseShell(`a 'b c' "d;e" f\\ g; h|i && j>k 2>&1 &>l`).commands, [['a', 'b c', 'd;e', 'f g'], ['h'], ['i'], ['j']]);
  assert.deepEqual(parseShell('a>b >>c 2>d').redirects, ['b', 'c', 'd']);
});
