// Detached processes (detached.ts, 2026-11-30): the `ps` and `lsof` shapes (macos.ts procsWithEnv, stdoutOf),
// which processes count, their end, a restart, their view's file and the stop. Invented processes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseStdout, procsWithEnv, startMs, stdoutOf, unvis } from '../src/macos.ts';
import type { Proc } from '../src/macos.ts';
import { BUSY_MS, Detached, MARK, SCAN_MS, SLOW_SCAN_MS, descendants } from '../src/detached.ts';
import { Terms } from '../src/terms.ts';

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
    '    1     0 Mon Nov 30 08:00:00 2026     /sbin/launchd',
    '  310     1 Mon Nov 30 12:35:29 2026     sh -c sleep 300; echo done',
    '  311   310 Wed Nov  4 09:00:00 2026     sleep 300',
    `  320   200 Mon Nov 30 12:35:30 2026     env ${MARK}=${S2} grep x`,
    '  330   200 Mon Nov 30 12:35:31 2026     vim notes.md',
    '  340   200 Mon Nov 30 12:35:32 2026     new since the first run',
  ].join('\n') + '\n';
  const ps = fakePs(env, plain);
  const got = await procsWithEnv(MARK, { bin: ps.bin, uid: 501 });
  assert.deepEqual(got, [
    { pid: 1, ppid: 0, start: 'Mon Nov 30 08:00:00 2026', command: '/sbin/launchd', env: false, value: null },
    { pid: 310, ppid: 1, start: 'Mon Nov 30 12:35:29 2026', command: 'sh -c sleep 300; echo done', env: false, value: null },
    { pid: 311, ppid: 310, start: 'Wed Nov  4 09:00:00 2026', command: 'sleep 300', env: true, value: S1 },
    { pid: 320, ppid: 200, start: 'Mon Nov 30 12:35:30 2026', command: `env ${MARK}=${S2} grep x`, env: true, value: null },
    { pid: 330, ppid: 200, start: 'Mon Nov 30 12:35:31 2026', command: 'vim notes.md', env: true, value: null },
    { pid: 340, ppid: 200, start: 'Mon Nov 30 12:35:32 2026', command: 'new since the first run', env: false, value: null },
  ]);
  assert.deepEqual(ps.calls(), ['-wwxE -U 501 -o pid=,command=', '-wwx -U 501 -o pid=,ppid=,lstart=,command=']);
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

const START = 'Mon Nov 30 12:00:00 2026';
// a process with the mark (value), one that shows an environment without it (null), or a shell, its environment hidden ('hidden')
const proc = (pid: number, ppid: number, value: string | null | 'hidden', command = `sleep ${pid}`, start = START): Proc =>
  ({ pid, ppid, start, command, env: value !== 'hidden', value: value === 'hidden' ? null : value });
const DAEMON = 90;
// the daemon, its CLI (marked) and a Bash call's shell under it
const base = [proc(1, 0, null, '/sbin/launchd'), proc(80, 1, null, '/Applications/Synopia.app/Contents/MacOS/Synopia'), proc(DAEMON, 80, null, 'node main.ts'), proc(100, DAEMON, S1, 'claude')];

function harness(list: () => Proc[] | null, o: { stdout?: Record<number, { kind: 'file' | 'null' | 'pipe' | 'tty' | 'other' | 'none'; path: string }>; terms?: Terms; open?: string[] } = {}) {
  const changed: string[] = [], signals: [number, string][] = [];
  let now = Date.UTC(2026, 10, 30, 13, 0, 0);
  const d = new Detached({
    list: async () => list(), stdout: async (pid) => o.stdout?.[pid] ?? { kind: 'null', path: '/dev/null' },
    startOf: async (pid) => list()?.find((p) => p.pid === pid)?.start ?? '', alive: (pid) => !!list()?.some((p) => p.pid === pid),
    signal: (pid, sig) => { signals.push([pid, sig]); },
    now: () => now, terms: o.terms, wanted: (sid) => (o.open ?? [S1, S2]).includes(sid), changed: (sid) => changed.push(sid),
    isClaude: (c) => c.includes('claude-agent-sdk'), self: DAEMON, scanMs: 0, fileMs: 0, killMs: 20,
  });
  return { d, changed, signals, later: (ms: number) => { now += ms; } };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test('Detached: only top-level detached jobs of open sessions count', async () => {
  const procs = [
    ...base,
    proc(400, 1, 'hidden', 'nohup sh -c python3 measure.py'), // detached: launchd's child, a shell (environment hidden)
    proc(401, 400, S1, 'python3 measure.py'), // its child, marked: the job is 400, not a run of its own
    proc(402, 401, S1, 'sleep 1'),
    proc(410, 100, 'hidden', '/bin/zsh -c sleep 5'), // a Bash call's shell while it runs, under the CLI and the daemon
    proc(411, 410, S1, 'sleep 5'),
    proc(415, 1, S1, 'claude'), // a marked process under launchd that isn't the bundled CLI: a job (named claude by chance)
    proc(420, 1, S1, '/x/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'), // an orphaned Claude Code
    proc(421, 420, S1, 'sleep 9'),
    proc(425, 1, null, '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'),
    proc(426, 425, 'hidden', '-zsh'),
    proc(427, 426, S1, 'sleep 30'), // under a process that shows an environment without the mark: not ours
    proc(430, 1, 'not-a-session'),
    proc(440, 1, '0d0d0d0d-9999-4999-8999-999999999999'), // a session that isn't open
    proc(450, 1, S2, 'tail -f /tmp/run.log', 'Wed Nov  4 09:00:00 2026'),
  ];
  const h = harness(() => procs);
  await h.d.scan();
  await settle();
  const one = h.d.of(S1);
  assert.deepEqual(one.map((r) => [r.pid, r.cmd]), [[400, 'nohup sh -c python3 measure.py'], [415, 'claude']]);
  assert.equal(one[0].id, `detached:400:${Date.UTC(2026, 10, 30, 12, 0, 0)}`);
  assert.equal(one[0].at, Date.UTC(2026, 10, 30, 12, 0, 0), 'its age from its start');
  assert.equal(one[0].end, null);
  assert.equal(one[0].out, 'null');
  assert.deepEqual(h.d.of(S2).map((r) => r.pid), [450]);
  assert.ok(h.changed.includes(S1) && h.changed.includes(S2));
});

test('Detached: it lasts while its process does, its marked children aside; gone, it ended; a failed listing changes nothing', async () => {
  let procs: Proc[] | null = [...base, proc(400, 1, 'hidden', 'sh -c loop'), proc(401, 400, S1, 'sleep 1')];
  const h = harness(() => procs);
  await h.d.scan();
  procs = [...base, proc(400, 1, 'hidden', 'sh -c loop')]; // between two sleeps: no marked process in it
  await h.d.scan();
  assert.equal(h.d.of(S1)[0].end, null, 'still running');
  procs = null;
  await h.d.scan();
  assert.equal(h.d.of(S1)[0].end, null, 'unknown is not ended');
  procs = [...base, proc(400, 1, 'hidden', 'sh -c other', 'Mon Nov 30 12:59:00 2026')]; // the pid used again
  h.later(5000);
  await h.d.scan();
  assert.equal(h.d.of(S1)[0].end, Date.UTC(2026, 10, 30, 13, 0, 5));
  assert.equal(h.d.of(S1)[0].stopped, false);
});

test('Detached: a restart finds the same job with the same id', async () => {
  const procs = [...base, proc(400, 1, 'hidden', 'nohup ./bench.sh', 'Mon Nov 30 11:00:00 2026'), proc(401, 400, S1, './bench-step')];
  const a = harness(() => procs), b = harness(() => procs);
  await a.d.scan();
  await b.d.scan(); // a new daemon: nothing carried over
  assert.deepEqual(b.d.of(S1).map((r) => r.id), a.d.of(S1).map((r) => r.id));
  assert.equal(b.d.of(S1)[0].at, Date.UTC(2026, 10, 30, 11, 0, 0));
});

test('Detached: its view is a terminal with the tail of its stdout file, growing while it runs', async () => {
  const dir = tmp(), file = path.join(dir, 'out.log');
  fs.writeFileSync(file, 'step 1\n');
  let procs = [...base, proc(400, 1, S1)];
  const terms = new Terms({ tickMs: 1 });
  const h = harness(() => procs, { terms, stdout: { 400: { kind: 'file', path: file } } });
  await h.d.scan();
  await settle();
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
  await settle();
  assert.equal(term.snapshot().data, 'step 1\nstep 2\ndone\n', 'the last lines read at its end');
  assert.equal(term.live, false);
});

test('Detached: stop sends SIGTERM to it and its children, SIGKILL to what is left', async () => {
  const procs = [...base, proc(400, 1, 'hidden', 'nohup sh -c ./long.sh'), proc(401, 400, 'hidden', 'sh ./long.sh'), proc(402, 401, S1, 'sleep 600'), proc(500, 1, S1, 'other')];
  const h = harness(() => procs);
  await h.d.scan();
  const id = h.d.of(S1)[0].id;
  assert.deepEqual(descendants(procs, 400).map((x) => x.pid), [401, 402]);
  assert.deepEqual(await h.d.stopRun(S2, id), { ok: false, error: 'That process isn\'t running any more.' }, 'another session\'s');
  assert.deepEqual(await h.d.stopRun(S1, id), { ok: true, sid: S1 });
  assert.deepEqual(h.signals, [[400, 'SIGTERM'], [401, 'SIGTERM'], [402, 'SIGTERM']]);
  assert.equal(h.d.of(S1)[0].stopped, true);
  await settle(); // past killMs: all three still listed, so all get SIGKILL
  assert.deepEqual(h.signals.slice(3), [[400, 'SIGKILL'], [401, 'SIGKILL'], [402, 'SIGKILL']]);
});

test('Detached: a pid that now names another process is not stopped', async () => {
  let procs = [...base, proc(400, 1, S1, 'sleep 1')];
  const h = harness(() => procs);
  await h.d.scan();
  const id = h.d.of(S1)[0].id;
  procs = [...base, proc(400, 1, S1, 'sleep 1', 'Mon Nov 30 12:30:00 2026')];
  assert.equal((await h.d.stopRun(S1, id)).ok, false);
  assert.deepEqual(h.signals, []);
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
