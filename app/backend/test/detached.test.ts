// Detached runs (detached.ts, 2026-11-30, 2026-12-01): the `ps` and `lsof` shapes (macos.ts procsWithEnv, stdoutOf),
// which processes count, one run per Bash call and its minimum life, their end, a restart, their view's file and the
// stop; the Bash calls a transcript gives (Transcript.bashCalls). Invented processes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseStdout, procsWithEnv, startMs, stdoutOf, unvis } from '../src/macos.ts';
import type { Proc } from '../src/macos.ts';
import { BUSY_MS, Detached, MARK, MIN_LIFE_MS, SCAN_MS, SLOW_SCAN_MS, descendants, windowCall } from '../src/detached.ts';
import { Terms } from '../src/terms.ts';
import { Transcript } from '../src/transcript.ts';
import type { BashCall } from '../src/transcript.ts';

const S1 = '0d0d0d0d-1111-4222-8333-444444444444';
const S2 = '0d0d0d0d-5555-4666-8777-888888888888';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-detached-'));

// A stand-in for /bin/ps: the environment listing for `-wwxE`, the plain one for `-wwx`; every call's
// arguments go to a file, one line each.
function fakePs(envOut: string, plainOut: string): { bin: string; calls: () => string[] } {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'env.txt'), envOut);
  fs.writeFileSync(path.join(dir, 'plain.txt'), plainOut);
  const bin = path.join(dir, 'ps'), calls = path.join(dir, 'calls.txt');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$1" in\n  -wwxE) cat "${dir}/env.txt" ;;\n  -wwx) cat "${dir}/plain.txt" ;;\nesac\n`, { mode: 0o755 });
  return { bin, calls: () => fs.readFileSync(calls, 'utf8').trim().split('\n') };
}

test('procsWithEnv: two ps runs; the variable only after the arguments; a shell shows no environment', async () => {
  const env = [
    '    1 /sbin/launchd',
    '  310 sh -c sleep 300; echo done', // a shell: ps -E shows its arguments alone
    `  311 sleep 300 PATH=/usr/bin ${MARK}=${S1} HOME=/Users/fixture`,
    `  320 env ${MARK}=${S2} grep x PATH=/usr/bin`, // named in its arguments only
    '  330 vim notes.md PATH=/usr/bin',
  ].join('\n') + '\n';
  const plain = [
    '    1     0     1 Mon Nov 30 08:00:00 2026     /sbin/launchd',
    '  310     1   305 Mon Nov 30 12:35:29 2026     sh -c sleep 300; echo done', // its group: the Bash call's shell, gone
    '  311   310   305 Wed Nov  4 09:00:00 2026     sleep 300',
    `  320   200   200 Mon Nov 30 12:35:30 2026     env ${MARK}=${S2} grep x`,
    '  330   200   200 Mon Nov 30 12:35:31 2026     vim notes.md',
    '  340   200   200 Mon Nov 30 12:35:32 2026     new since the first run',
  ].join('\n') + '\n';
  const ps = fakePs(env, plain);
  const got = await procsWithEnv(MARK, { bin: ps.bin, uid: 501 });
  assert.deepEqual(got, [
    { pid: 1, ppid: 0, pgid: 1, start: 'Mon Nov 30 08:00:00 2026', command: '/sbin/launchd', env: false, value: null },
    { pid: 310, ppid: 1, pgid: 305, start: 'Mon Nov 30 12:35:29 2026', command: 'sh -c sleep 300; echo done', env: false, value: null },
    { pid: 311, ppid: 310, pgid: 305, start: 'Wed Nov  4 09:00:00 2026', command: 'sleep 300', env: true, value: S1 },
    { pid: 320, ppid: 200, pgid: 200, start: 'Mon Nov 30 12:35:30 2026', command: `env ${MARK}=${S2} grep x`, env: true, value: null },
    { pid: 330, ppid: 200, pgid: 200, start: 'Mon Nov 30 12:35:31 2026', command: 'vim notes.md', env: true, value: null },
    { pid: 340, ppid: 200, pgid: 200, start: 'Mon Nov 30 12:35:32 2026', command: 'new since the first run', env: false, value: null },
  ]);
  assert.deepEqual(ps.calls(), ['-wwxE -U 501 -o pid=,command=', '-wwx -U 501 -o pid=,ppid=,pgid=,lstart=,command=']);
});

test('procsWithEnv: a failure or a timeout is null', async () => {
  const bad = fakePs('', '');
  fs.writeFileSync(bad.bin, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  assert.equal(await procsWithEnv(MARK, { bin: bad.bin }), null);
  const slow = fakePs('', '');
  fs.writeFileSync(slow.bin, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
  assert.equal(await procsWithEnv(MARK, { bin: slow.bin, timeoutMs: 100 }), null);
});

test('startMs and unvis: ps text to a time and to the command', () => {
  assert.equal(startMs('Mon Nov 30 12:35:29 2026'), Date.UTC(2026, 10, 30, 12, 35, 29));
  assert.equal(startMs('Wed Nov  4 09:00:00 2026'), Date.UTC(2026, 10, 4, 9, 0, 0));
  assert.ok(Number.isNaN(startMs('')));
  assert.equal(unvis('sh -c sleep 1\\012echo x'), 'sh -c sleep 1\necho x');
});

test('stdoutOf: lsof field output for a file, /dev/null, a pipe, a terminal, none', async () => {
  assert.deepEqual(parseStdout('p310\nf1\ntREG\nn/private/tmp/run/out.log\n'), { kind: 'file', path: '/private/tmp/run/out.log' });
  assert.deepEqual(parseStdout('p310\nf1\ntCHR\nn/dev/null\n'), { kind: 'null', path: '/dev/null' });
  assert.deepEqual(parseStdout('p310\nf1\ntPIPE\nn->0x1234abcd\n'), { kind: 'pipe', path: '' });
  assert.deepEqual(parseStdout('p310\nf1\ntCHR\nn/dev/ttys004\n'), { kind: 'tty', path: '/dev/ttys004' });
  assert.deepEqual(parseStdout('p310\nf1\ntunix\nn->0xabc\n'), { kind: 'other', path: '->0xabc' });
  assert.deepEqual(parseStdout('p310\n'), { kind: 'none', path: '' }, 'no descriptor 1');
  const dir = tmp(), bin = path.join(dir, 'lsof'), calls = path.join(dir, 'calls.txt');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" > "${calls}"\nprintf 'p310\\nf1\\ntREG\\nn/tmp/x.log\\n'\n`, { mode: 0o755 });
  assert.deepEqual(await stdoutOf(310, { bin }), { kind: 'file', path: '/tmp/x.log' });
  assert.equal(fs.readFileSync(calls, 'utf8').trim(), '-p 310 -a -d 1 -Ftn');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(await stdoutOf(310, { bin }), null, 'no such process');
});

// ---------- the runs ----------

const T = (h: number, m: number, s: number) => Date.UTC(2026, 10, 30, h, m, s);
const ps = (h: number, m: number, s: number) => `Mon Nov 30 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')} 2026`;
const START = ps(12, 0, 0);
// a process with the mark (value), one that shows an environment without it (null), or a shell, its environment hidden
// ('hidden'); its process group its own unless given (a Bash call's shell's, which may be gone)
const proc = (pid: number, ppid: number, value: string | null | 'hidden', command = `sleep ${pid}`, start = START, pgid = pid): Proc =>
  ({ pid, ppid, pgid, start, command, env: value !== 'hidden', value: value === 'hidden' ? null : value });
const DAEMON = 90;
// the daemon and its CLI (marked)
const base = [proc(1, 0, null, '/sbin/launchd'), proc(80, 1, null, '/Applications/Synopia.app/Contents/MacOS/Synopia'), proc(DAEMON, 80, null, 'node main.ts'), proc(100, DAEMON, S1, 'claude')];
// a Bash call; SHELL the process group of the one that started the measurement (its shell is gone)
const call = (id: string, start: number, end: number | null, description = '', command = 'made-up command'): BashCall => ({ id, description, command, start, end });
const SHELL = 399;
const MEASURE = call('toolu_meas', T(12, 0, 0) - 500, T(12, 0, 1), 'Start the long measurement', 'nohup python3 measure.py > m.log 2>&1 &');

function harness(list: () => Proc[] | null, o: { calls?: Record<string, BashCall[]>; stdout?: Record<number, { kind: 'file' | 'null' | 'pipe' | 'tty' | 'other' | 'none'; path: string }>; terms?: Terms; open?: string[]; now?: number } = {}) {
  const changed: string[] = [], signals: [number, string][] = [];
  let now = o.now ?? T(13, 0, 0);
  const calls = o.calls ?? { [S1]: [MEASURE] };
  const d = new Detached({
    list: async () => list(), calls: (sid) => calls[sid] ?? [], stdout: async (pid) => o.stdout?.[pid] ?? { kind: 'null', path: '/dev/null' },
    startOf: async (pid) => list()?.find((p) => p.pid === pid)?.start ?? '', alive: (pid) => !!list()?.some((p) => p.pid === pid),
    signal: (pid, sig) => { signals.push([pid, sig]); },
    now: () => now, terms: o.terms, wanted: (sid) => (o.open ?? [S1, S2]).includes(sid), changed: (sid) => changed.push(sid),
    isClaude: (c) => c.includes('claude-agent-sdk'), self: DAEMON, scanMs: 0, fileMs: 0, killMs: 20,
  });
  return { d, changed, signals, calls, at: (ms: number) => { now = ms; }, later: (ms: number) => { now += ms; } };
}
const settle = () => new Promise((r) => setTimeout(r, 30));
// the file reads run on their own (a scan starts them, never awaits them): waited for by what they leave, not a sleep
async function until(ok: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 10_000; !ok();) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('Detached: one run per Bash call, named by the call, its leftovers its members (2026-12-01)', async () => {
  const tests = call('toolu_tests', T(12, 10, 0), T(12, 10, 20), 'Run the browser tests', 'npx playwright test');
  const tail = call('toolu_tail', Date.UTC(2026, 10, 4, 8, 59, 59), Date.UTC(2026, 10, 4, 9, 0, 0), '', 'nohup tail -f /tmp/run.log > /dev/null &');
  const procs = [
    ...base,
    proc(400, 1, 'hidden', 'nohup sh -c python3 measure.py', START, SHELL), // launchd's child, a shell (environment hidden)
    proc(401, 400, S1, 'python3 measure.py', START, SHELL), // its child, marked: part of 400, not a top of its own
    proc(402, 401, S1, 'sleep 1', START, SHELL),
    proc(405, 1, S1, '/Users/fixture/Library/Caches/ms-playwright/chromium-1/chrome', ps(12, 0, 1)), // its own group (setsid): by its start
    proc(406, 1, S1, '/Users/fixture/.asdf/installs/nodejs/22/bin/node driver.js', START, SHELL), // the same call's group
    proc(410, 100, 'hidden', '/bin/zsh -c sleep 5'), // a Bash call's shell while it runs, under the CLI and the daemon
    proc(411, 410, S1, 'sleep 5', START, 410),
    proc(415, 1, S1, 'claude', ps(12, 10, 5), 412), // a marked top that isn't the bundled CLI: a leftover (named claude by chance)
    proc(420, 1, S1, '/x/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'), // an orphaned Claude Code
    proc(421, 420, S1, 'sleep 9'),
    proc(425, 1, null, '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'),
    proc(426, 425, 'hidden', '-zsh'),
    proc(427, 426, S1, 'sleep 30'), // under a process that shows an environment without the mark: not ours
    proc(430, 1, 'not-a-session'),
    proc(440, 1, '0d0d0d0d-9999-4999-8999-999999999999'), // a session that isn't open
    proc(445, 1, S1, 'sleep 445', ps(11, 0, 0)), // started in no Bash call of the session: not shown
    proc(450, 1, S2, 'tail -f /tmp/run.log', 'Wed Nov  4 09:00:00 2026'),
  ];
  const h = harness(() => procs, { calls: { [S1]: [MEASURE, tests], [S2]: [tail] } });
  await h.d.scan();
  await settle();
  const one = h.d.of(S1);
  assert.deepEqual(one.map((r) => [r.id, r.description, r.cmd, r.pid, r.pids]), [
    ['detached:toolu_meas', 'Start the long measurement', 'nohup python3 measure.py > m.log 2>&1 &', 400, [400, 406, 405]],
    ['detached:toolu_tests', 'Run the browser tests', 'npx playwright test', 415, [415]],
  ]);
  assert.equal(one[0].at, T(12, 0, 0), 'its age from its first member\'s start');
  assert.equal(one[0].end, null);
  assert.equal(one[0].out, 'null');
  assert.deepEqual(h.d.of(S2).map((r) => [r.id, r.description, r.cmd]), [['detached:toolu_tail', '', 'nohup tail -f /tmp/run.log > /dev/null &']]);
  assert.ok(h.changed.includes(S1) && h.changed.includes(S2));
});

test('Detached: nothing under a Bash call that still runs, in the foreground or as a background shell (2026-12-01)', async () => {
  const fg = call('toolu_fg', T(12, 0, 0) - 500, null, 'Run the tests');
  const bgShell = call('toolu_bg', T(11, 59, 0), null, 'Serve the docs');
  const later = call('toolu_later', T(12, 0, 4), T(12, 0, 6), 'List the files');
  let procs = [
    ...base,
    proc(400, 1, S1, '/Users/fixture/Library/Caches/ms-playwright/chromium-1/chrome', START, SHELL), // re-parented while its call runs
    proc(410, 100, 'hidden', '/bin/zsh -c make serve', ps(11, 59, 0)), // a background shell, still under the CLI
    proc(412, 1, S1, 'node serve.js', ps(12, 0, 5), 410), // a double fork of it, in its group, in another call's window
  ];
  const h = harness(() => procs, { calls: { [S1]: [bgShell, fg, later] }, now: T(12, 0, 10) });
  await h.d.scan();
  h.at(T(12, 5, 0));
  await h.d.scan();
  assert.deepEqual(h.d.of(S1), [], 'its call runs: no run; the background shell\'s group: not the later call\'s');
  fg.end = T(12, 5, 0);
  h.at(T(12, 5, 10));
  await h.d.scan();
  assert.deepEqual(h.d.of(S1), [], 'over, but not past its minimum life');
  h.at(fg.end + MIN_LIFE_MS);
  await h.d.scan();
  assert.deepEqual(h.d.of(S1).map((r) => [r.id, r.pids]), [['detached:toolu_fg', [400]]], `${MIN_LIFE_MS} ms after its call`);
  procs = procs.filter((p) => p.pid !== 410); // the background shell ends: its double fork is a leftover of its call (by the shell's start, not the later call's window)
  bgShell.end = T(12, 6, 0);
  h.at(T(12, 6, 30));
  await h.d.scan();
  assert.deepEqual(h.d.of(S1).map((r) => r.id), ['detached:toolu_fg', 'detached:toolu_bg']);
});

test('Detached: a test run\'s helpers that exit within the minimum life never show, nor reach Past (2026-12-01)', async () => {
  const run = call('toolu_tests', T(12, 10, 0), T(12, 10, 20), 'Run the browser tests', 'npx playwright test');
  const helpers = [
    proc(405, 1, S1, '/Users/fixture/Library/Caches/ms-playwright/chromium-1/chrome', ps(12, 10, 10)),
    proc(406, 1, S1, '/Users/fixture/.asdf/installs/nodejs/22/bin/node worker.js', ps(12, 10, 10), 404),
    proc(407, 1, S1, '/Users/fixture/.asdf/installs/nodejs/22/bin/node worker.js', ps(12, 10, 11), 404),
  ];
  const server = proc(400, 1, S1, 'node server.js', ps(12, 10, 12), 404); // the same call's, meant to outlive it
  let procs = [...base, ...helpers, server];
  const h = harness(() => procs, { calls: { [S1]: [run] }, now: T(12, 10, 21) });
  await h.d.scan();
  h.at(T(12, 10, 33));
  await h.d.scan();
  assert.deepEqual(h.d.of(S1), []);
  procs = [...base, server]; // the helpers exit 15 s after the run
  h.at(T(12, 10, 51));
  await h.d.scan();
  const runs = h.d.of(S1);
  assert.deepEqual(runs.map((r) => [r.id, r.pid, r.pids, r.end]), [['detached:toolu_tests', 400, [400], null]], 'only what outlived it, in one run');
  procs = [...base];
  h.at(T(12, 11, 0));
  await h.d.scan();
  assert.deepEqual(h.d.of(S1).map((r) => r.end), [T(12, 11, 0)], 'the one run ended: Past holds it alone');
});

test('Detached: it lasts while any member does; a later top of its group joins; gone, it ended; a failed listing changes nothing', async () => {
  let procs: Proc[] | null = [...base, proc(400, 1, 'hidden', 'sh -c loop', START, SHELL), proc(401, 400, S1, 'sleep 1', START, SHELL)];
  const h = harness(() => procs);
  await h.d.scan();
  procs = [...base, proc(400, 1, 'hidden', 'sh -c loop', START, SHELL)]; // between two sleeps: no marked process in it
  await h.d.scan();
  assert.equal(h.d.of(S1)[0].end, null, 'still running');
  procs = [...base, proc(406, 1, S1, 'node worker.js', ps(12, 30, 0), SHELL)]; // 400 ended, a child it left is adopted
  await h.d.scan();
  assert.deepEqual(h.d.of(S1).map((r) => [r.id, r.pid, r.pids, r.end]), [['detached:toolu_meas', 400, [406], null]]);
  procs = null;
  await h.d.scan();
  assert.equal(h.d.of(S1)[0].end, null, 'unknown is not ended');
  procs = [...base, proc(406, 1, S1, 'other', ps(12, 59, 0), 777)]; // the pid used again, by another call's process
  h.later(5000);
  await h.d.scan();
  assert.equal(h.d.of(S1)[0].end, T(13, 0, 5));
  assert.equal(h.d.of(S1)[0].stopped, false);
});

test('Detached: a restart finds the same run with the same id', async () => {
  const procs = [...base, proc(400, 1, 'hidden', 'nohup ./bench.sh', START, SHELL), proc(401, 400, S1, './bench-step', START, SHELL)];
  const a = harness(() => procs), b = harness(() => procs);
  await a.d.scan();
  await b.d.scan(); // a new daemon: nothing carried over, the same transcript
  assert.deepEqual(b.d.of(S1).map((r) => r.id), ['detached:toolu_meas']);
  assert.deepEqual(b.d.of(S1).map((r) => r.id), a.d.of(S1).map((r) => r.id));
  assert.equal(b.d.of(S1)[0].at, T(12, 0, 0));
});

test('Detached: its view is a terminal with the tail of its top member\'s stdout file, growing while it runs', async () => {
  const dir = tmp(), file = path.join(dir, 'out.log');
  fs.writeFileSync(file, 'step 1\n');
  let procs = [...base, proc(400, 1, S1, 'python3 measure.py', START, SHELL), proc(406, 1, S1, 'node worker.js', START, SHELL)];
  const terms = new Terms({ tickMs: 1 });
  const h = harness(() => procs, { terms, stdout: { 400: { kind: 'file', path: file } } });
  await h.d.scan();
  await until(() => terms.get(h.d.of(S1)[0]?.id ?? '')?.snapshot().data === 'step 1\n', 'the file\'s first read');
  const r = h.d.of(S1)[0];
  assert.equal(r.out, 'file');
  assert.equal(r.path, file);
  const term = terms.get(r.id);
  assert.ok(term, 'a terminal for its view');
  assert.equal(term.snapshot().data, 'step 1\n');
  fs.appendFileSync(file, 'step 2\n');
  await h.d.readFiles();
  assert.equal(term.snapshot().data, 'step 1\nstep 2\n');
  assert.equal(term.live, true);
  fs.appendFileSync(file, 'done\n');
  procs = [...base];
  await h.d.scan();
  await until(() => !term.live, 'its terminal ended');
  assert.equal(term.snapshot().data, 'step 1\nstep 2\ndone\n', 'the last lines read at its end');
  assert.equal(term.live, false);
});

test('Detached: stop sends SIGTERM to every member and its children, SIGKILL to what is left', async () => {
  const procs = [...base, proc(400, 1, 'hidden', 'nohup sh -c ./long.sh', START, SHELL), proc(401, 400, 'hidden', 'sh ./long.sh', START, SHELL),
    proc(402, 401, S1, 'sleep 600', START, SHELL), proc(406, 1, S1, 'node worker.js', START, SHELL), proc(500, 1, S1, 'other', ps(11, 0, 0))];
  const h = harness(() => procs);
  await h.d.scan();
  const id = h.d.of(S1)[0].id;
  assert.deepEqual(descendants(procs, 400).map((x) => x.pid), [401, 402]);
  assert.deepEqual(await h.d.stopRun(S2, id), { ok: false, error: 'That process isn\'t running any more.' }, 'another session\'s');
  assert.deepEqual(await h.d.stopRun(S1, id), { ok: true, sid: S1 });
  assert.deepEqual(h.signals, [[400, 'SIGTERM'], [401, 'SIGTERM'], [402, 'SIGTERM'], [406, 'SIGTERM']]);
  assert.equal(h.d.of(S1)[0].stopped, true);
  await settle(); // past killMs: all four still listed, so all get SIGKILL
  assert.deepEqual(h.signals.slice(4), [[400, 'SIGKILL'], [401, 'SIGKILL'], [402, 'SIGKILL'], [406, 'SIGKILL']]);
});

test('Detached: a pid that now names another process is not stopped', async () => {
  let procs = [...base, proc(400, 1, S1, 'sleep 1', START, SHELL)];
  const h = harness(() => procs);
  await h.d.scan();
  const id = h.d.of(S1)[0].id;
  procs = [...base, proc(400, 1, S1, 'sleep 1', ps(12, 30, 0), SHELL)];
  assert.equal((await h.d.stopRun(S1, id)).ok, false);
  assert.deepEqual(h.signals, []);
});

test('windowCall: the latest call that started no later and ended no earlier, a second either side', () => {
  const a = call('a', T(12, 0, 0), T(12, 5, 0)), b = call('b', T(12, 1, 0), T(12, 2, 0)), c = call('c', T(12, 9, 0), null);
  const calls = [a, b, c];
  assert.equal(windowCall(calls, T(12, 0, 30))?.id, 'a');
  assert.equal(windowCall(calls, T(12, 1, 30))?.id, 'b', 'overlapping: the later one');
  assert.equal(windowCall(calls, T(12, 2, 1))?.id, 'b', 'a second after its end');
  assert.equal(windowCall(calls, T(12, 2, 2))?.id, 'a');
  assert.equal(windowCall(calls, T(11, 59, 58))?.id, 'a', 'ps gives whole seconds: started in the second before');
  assert.equal(windowCall(calls, T(11, 59, 57)), null);
  assert.equal(windowCall(calls, T(12, 7, 0)), null);
  assert.equal(windowCall(calls, T(12, 30, 0))?.id, 'c', 'one that still runs');
});

test('Transcript.bashCalls: each Bash call with its start and end, from the records', () => {
  const t = new Transcript({ home: '/Users/fixture' });
  const use = (uuid: string, ts: string, id: string, input: Record<string, unknown>) =>
    ({ type: 'assistant', uuid, timestamp: ts, message: { role: 'assistant', id: `msg_${uuid}`, content: [{ type: 'tool_use', id, name: 'Bash', input }] } });
  const result = (uuid: string, ts: string, id: string) => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  t.pushAll([
    use('b1', '2026-11-24T10:00:00.000Z', 'toolu_fg', { command: 'npx playwright test', description: 'Run the browser tests' }),
    result('b2', '2026-11-24T10:00:20.000Z', 'toolu_fg'),
    use('b3', '2026-11-24T10:01:00.000Z', 'toolu_bg', { command: 'make serve', description: 'Serve the docs', run_in_background: true }),
    result('b4', '2026-11-24T10:01:01.000Z', 'toolu_bg'),
    use('b5', '2026-11-24T10:02:00.000Z', 'toolu_open', { command: 'sleep 100' }),
  ]);
  const at = (s: string) => Date.parse(s);
  assert.deepEqual(t.bashCalls(), [
    { id: 'toolu_fg', description: 'Run the browser tests', command: 'npx playwright test', start: at('2026-11-24T10:00:00.000Z'), end: at('2026-11-24T10:00:20.000Z') },
    { id: 'toolu_bg', description: 'Serve the docs', command: 'make serve', start: at('2026-11-24T10:01:00.000Z'), end: null },
    { id: 'toolu_open', description: '', command: 'sleep 100', start: at('2026-11-24T10:02:00.000Z'), end: null },
  ], 'a background shell runs past its result; one with no result runs');
  t.processEnded('2026-11-24T10:05:00.000Z');
  assert.deepEqual(t.bashCalls().map((c) => c.end), [at('2026-11-24T10:00:20.000Z'), at('2026-11-24T10:05:00.000Z'), at('2026-11-24T10:05:00.000Z')], 'the session\'s process ended: so did they');
});

test('Detached: the scan\'s pace, fast for a minute after a Bash call starts or ends, slow otherwise (2026-11-30)', async () => {
  let looks = 0, now = 1_000_000;
  const d = new Detached({ list: async () => { looks++; return base; }, now: () => now });
  assert.equal(d.pace, SLOW_SCAN_MS, 'no Bash call yet');
  d.bash();
  assert.equal(d.pace, SCAN_MS);
  now += BUSY_MS - 1;
  assert.equal(d.pace, SCAN_MS);
  now += 2;
  assert.equal(d.pace, SLOW_SCAN_MS, 'a minute later');
  assert.equal(looks, 0, 'not started: no scan');
});
