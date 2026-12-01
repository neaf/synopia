// leftovers.ts: a subagent's leftover shells and monitors matched to processes in the session's tree (2026-12-01).
// The `ps` lines have the shape a live check showed (docs/Claude Code transcripts.md, "A subagent left with work the
// CLI still lists"): the CLI's shell with the command inside `eval '…'`, its quotes escaped, a tab or newline as \ooo.
// Invented commands, pids and times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommands } from '../src/macos.ts';
import { Leftovers, QUIET_MS, START_SLACK_MS, allEnded, flat, processOf } from '../src/leftovers.ts';
import type { Leftover } from '../src/leftovers.ts';
import type { Background } from '../src/transcript.ts';

const PS = [
  '  700     1 Tue Dec  1 08:00:00 2026     /usr/local/bin/claude --resume',
  '  701   700 Tue Dec  1 08:10:04 2026     /bin/zsh -c source /tmp/snap.sh 2>/dev/null || true && eval \'sleep 900; echo \'"\'"\'bench done\'"\'"\'\' < /dev/null && pwd -P >| /tmp/claude-1a2b-cwd',
  '  702   701 Tue Dec  1 08:10:04 2026     sleep 900',
  '  703   700 Tue Dec  1 08:10:20 2026     /bin/zsh -c source /tmp/snap.sh 2>/dev/null || true && eval \'until test -f out.txt\\012do sleep 5\\011# wait\\012done\' < /dev/null && pwd -P >| /tmp/claude-3c4d-cwd',
  '  800     1 Tue Dec  1 08:10:04 2026     /bin/zsh -c eval \'tail -f run.log\'', // another session's: not in the tree
].join('\n');
const rows = parseCommands(PS);
const members = rows.filter((r) => r.pid !== 700 && r.pid !== 800);
const task = (toolUseId: string, command: string, start: string, kind: 'shell' | 'monitor' = 'shell'): Background => ({
  toolUseId, taskId: null, kind, description: '', command, timeout: null, persistent: false, start, status: 'running', summary: '', end: null, agentId: 'aaaa0001',
});

test('a task matches its process by command (quotes and \\ooo as ps shows them) and start', () => {
  assert.equal(rows.length, 5);
  assert.equal(flat("echo 'a  b'\n"), 'echo a b');
  assert.equal(processOf(task('t1', "sleep 900; echo 'bench done'", '2026-12-01T08:10:03.400Z'), members)?.pid, 701);
  assert.equal(processOf(task('t2', 'until test -f out.txt\ndo sleep 5\t# wait\ndone', '2026-12-01T08:10:19.000Z', 'monitor'), members)?.pid, 703);
  assert.equal(processOf(task('t3', 'tail -f run.log', '2026-12-01T08:10:04.000Z', 'monitor'), members), null, "another session's process is no match");
  assert.equal(processOf(task('t4', '', '2026-12-01T08:10:04.000Z', 'monitor'), members), undefined, 'no command (a WebSocket monitor): no match can be made');
  // two of the same command: the one that started near the task wins; a command match at another time still counts
  const twice = [...members, { pid: 704, ppid: 700, start: 'Tue Dec  1 09:00:00 2026', command: "/bin/zsh -c eval 'sleep 900; echo '\"'\"'bench done'\"'\"''" }];
  assert.equal(processOf(task('t5', "sleep 900; echo 'bench done'", '2026-12-01T09:00:01.000Z'), twice)?.pid, 704);
  assert.equal(processOf(task('t6', "sleep 900; echo 'bench done'", '2026-12-01T12:00:00.000Z'), members)?.pid, 701);
  assert.ok(START_SLACK_MS >= 1000, 'lstart has whole seconds');
});

test('all ended: no matching process, or with no match possible, quiet for QUIET_MS since its report', () => {
  const now = Date.parse('2026-12-01T09:00:00.000Z');
  const l = (tasks: Background[], quiet = '2026-12-01T08:50:00.000Z'): Leftover => ({ agent: 'aaaa0001', since: quiet, quiet, tasks });
  assert.equal(allEnded(l([task('t1', 'sleep 30', '2026-12-01T08:10:04.000Z')]), members, now), true, 'no process holds it');
  assert.equal(allEnded(l([task('t1', 'sleep 900', '2026-12-01T08:10:04.000Z')]), members, now), false, 'one does');
  assert.equal(allEnded(l([task('t1', 'sleep 30', '2026-12-01T08:10:04.000Z')]), null, now), false, 'no tree: the fallback, too soon');
  assert.equal(allEnded(l([task('t1', 'sleep 30', '2026-12-01T08:10:04.000Z')], new Date(now - QUIET_MS).toISOString()), null, now), true, 'quiet for 30 minutes');
  assert.equal(allEnded(l([task('t4', '', '2026-12-01T08:10:04.000Z', 'monitor')]), members, now), false, 'a WebSocket monitor: the fallback');
});

test('Leftovers: lists processes only when a subagent is left so, sets and clears what it found', async () => {
  let left: Leftover[] = [], lists = 0;
  const set: [string, string, number | null][] = [];
  const now = Date.parse('2026-12-01T09:00:00.000Z');
  const l = new Leftovers({
    ids: () => ['s1'], leftovers: () => left, set: (sid, agent, at) => set.push([sid, agent, at]), root: () => 700,
    list: async () => { lists++; return rows; }, now: () => now, everyMs: 0,
  });
  await l.check();
  assert.deepEqual([lists, set], [0, []], 'nothing left over: no ps');
  left = [{ agent: 'aaaa0001', since: '2026-12-01T08:50:00.000Z', quiet: '2026-12-01T08:50:00.000Z', tasks: [task('t1', 'sleep 900', '2026-12-01T08:10:04.000Z')] }];
  await l.check();
  assert.deepEqual(set.at(-1), ['s1', 'aaaa0001', null], 'its process runs');
  left = [{ ...left[0], tasks: [task('t1', 'sleep 30', '2026-12-01T08:10:04.000Z')] }];
  await l.check();
  assert.deepEqual(set.at(-1), ['s1', 'aaaa0001', now], 'none runs: done from now');
  await l.check();
  assert.deepEqual(set.at(-1), ['s1', 'aaaa0001', now], 'the time it was found stays');
  left = [];
  await l.check();
  assert.deepEqual([set.at(-1), lists], [['s1', 'aaaa0001', null], 3], 'no longer left so: cleared');
});
