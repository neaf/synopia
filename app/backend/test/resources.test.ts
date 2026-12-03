// resources.ts and its macOS facts (2026-11-30): memory per session from `footprint`, memory pressure, background
// priority by `taskpolicy` for sessions not in view. The macOS checks run on processes this test starts, never
// on anyone else's (docs/macOS.md "Memory of a process", "Background priority").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { footprints, parseFootprint, setBackground } from '../src/macos.ts';
import type { Row } from '../src/macos.ts';
import { Resources, hostOf, shown } from '../src/resources.ts';
import type { MemoryFrame } from '../src/resources.ts';
import { ownPid, endOwned } from './support/procs.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-res-'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MiB = 1024 * 1024, GiB = 1024 * MiB;
const START = 'Mon Nov 30 12:00:00 2026';
const row = (pid: number, ppid: number, start = START): Row => ({ pid, ppid, stat: 'S', start });
const pri = (pid: number) => Number(execFileSync('/bin/ps', ['-o', 'pri=', '-p', String(pid)], { encoding: 'utf8' }).trim());
// setBackground is null when taskpolicy didn't end within its 2 s (unknown, on a loaded machine): asked again, as resources.ts does on its next walk
const bg = async (pid: number, on: boolean) => { for (let n = 0; n < 5; n++) { const r = await setBackground(pid, on); if (r !== null) return r; } return null; };

// ---------- macOS facts, settled on this machine (docs/macOS.md) ----------

test('footprint JSON: processes[].pid and footprint, in units of `bytes per unit`', () => {
  // the shape of `footprint -j <file> -f bytes --pid …` (invented numbers)
  const text = JSON.stringify({ unit: 'byte', 'bytes per unit': 1, processes: [
    { name: 'node', pid: 4001, footprint: 91637392, auxiliary: { phys_footprint: 91670160, phys_footprint_peak: 91670160 } },
    { name: 'sleep', pid: 4002, footprint: 1081656 },
  ], errors: [], warnings: [], summary: {}, 'total footprint': 92719048 });
  assert.deepEqual([...(parseFootprint(text) ?? [])], [[4001, 91637392], [4002, 1081656]]);
  assert.deepEqual([...(parseFootprint(JSON.stringify({ 'bytes per unit': 16384, processes: [{ pid: 7, footprint: 2 }] })) ?? [])], [[7, 32768]], 'pages');
  assert.equal(parseFootprint('{"no": 1}'), null);
  assert.equal(parseFootprint('not json'), null);
});

test('footprint on processes this test started: each pid by --pid, a gone one left out, none found an empty map', async () => {
  const dir = tmp(), file = path.join(dir, 'fp.json');
  const a = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  const b = spawn(process.execPath, ['-e', 'const k = Buffer.alloc(40e6, 1); console.log("ready"); setTimeout(() => k, 30000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((r) => b.stdout?.once('data', r)); // its 40 MB are written
    await wait(100);
    const m = await footprints([a.pid as number, b.pid as number, 999_999], file);
    assert.ok(m, 'it ran');
    assert.deepEqual([...m.keys()].sort(), [a.pid, b.pid].sort(), 'the gone pid is left out');
    assert.ok((m.get(b.pid as number) ?? 0) > 40e6, 'the 40 MB buffer counts');
    assert.ok((m.get(a.pid as number) ?? 0) > 0);
    assert.deepEqual([...((await footprints([999_999], file)) ?? new Map([[0, 0]]))], [], 'none found: exit 66, empty');
    assert.deepEqual([...((await footprints([], file)) ?? new Map([[0, 0]]))], [], 'no pids: no call');
  } finally {
    a.kill('SIGKILL'); b.kill('SIGKILL');
  }
});

test('taskpolicy -b/-B on processes this test started: per pid, idempotent, a child forked later inherits it', async (t) => {
  const dir = tmp(), kid = path.join(dir, 'kid');
  // a shell that forks its child only when told, after it was put in the background state (a fixed sleep
  // raced taskpolicy on a loaded machine: the child came first). `read` is a builtin: nothing forks before.
  const sh = spawn('/bin/sh', ['-c', `read _; sleep 30 & echo $! > '${kid}'; wait`], { stdio: ['pipe', 'ignore', 'ignore'] });
  const p = sh.pid as number;
  try {
    await ownPid(p);
    // The runner may itself be in the background (Synopia puts a session not in view there, and this shell
    // inherits it): -B first starts the shell at normal priority, whatever the runner's is (docs/macOS.md).
    assert.equal(await bg(p, false), true, '-B on a fresh child');
    const before = pri(p);
    assert.equal(await bg(p, true), true);
    assert.equal(await bg(p, true), true, 'again: still fine');
    if (pri(p) === before && pri(process.pid) <= before) {
      // started by `taskpolicy -b <program>`, the runner's children stay in the background through -B
      t.skip(`the test runner runs at background priority that -B can't lift from its child (${pri(process.pid)})`);
      return;
    }
    assert.ok(pri(p) < before, `lower priority in the background state (${before} to ${pri(p)})`);
    sh.stdin?.write('go\n');
    for (const end = Date.now() + 120_000; !(fs.existsSync(kid) && fs.readFileSync(kid, 'utf8').endsWith('\n'));) {
      if (Date.now() > end) throw new Error('the shell never forked its child');
      await wait(20);
    }
    const k = Number(fs.readFileSync(kid, 'utf8'));
    assert.ok(pri(k) < before, 'the child forked after inherits it');
    assert.equal(await bg(p, false), true);
    assert.equal(pri(p), before, '-B: back');
    assert.ok(pri(k) < before, '-B on the parent leaves the child as it was');
    assert.equal(await bg(k, false), true);
    assert.equal(pri(k), before, 'each pid needs its own call');
    assert.equal(await bg(999_999, true), false, 'a gone pid: exit 70');
  } finally {
    await endOwned(); // the shell and its sleep, on a failure too
  }
});

// ---------- resources.ts ----------

function setup(o: { rows?: Row[]; fp?: Map<number, number>; total?: number; roots?: { sid: string; pids: number[] }[] } = {}) {
  const calls: [number, boolean][] = [];
  const changed: string[] = [], frames: MemoryFrame[] = [], pressure: boolean[] = [];
  let views = 0;
  const state = { rows: o.rows ?? [], fp: o.fp ?? new Map<number, number>(), roots: o.roots ?? [] };
  const r = new Resources({
    stateDir: tmp(), treeMs: 0, memMs: 0, totalMem: o.total ?? 16 * GiB,
    roots: () => state.roots,
    rows: async () => state.rows,
    footprint: async (pids) => new Map(pids.filter((p) => state.fp.has(p)).map((p) => [p, state.fp.get(p) as number])),
    background: async (pid, on) => { calls.push([pid, on]); return true; },
    firstView: () => 'A',
    changed: (sid) => changed.push(sid),
    broadcast: (f) => frames.push(f),
    onPressure: (on) => pressure.push(on),
    onView: () => views++,
  });
  return { r, calls, changed, frames, pressure, state, views: () => views };
}

// two sessions: A (CLI 100 with a shell 101 and its child 102) in view, B (CLI 200 and a detached job 300 with 301)
const TREE = [row(1, 0), row(50, 1), row(100, 50), row(101, 100), row(102, 101), row(200, 50), row(300, 1), row(301, 300), row(999, 1)];
const ROOTS = [{ sid: 'A', pids: [100] }, { sid: 'B', pids: [200, 300] }];

test('priority: every process of a session not in view goes to the background, the one in view comes back', async () => {
  const t = setup({ rows: TREE, roots: ROOTS });
  await t.r.walk();
  const by = (on: boolean) => t.calls.filter((c) => c[1] === on).map((c) => c[0]).sort((a, b) => a - b);
  assert.deepEqual(by(true), [200, 300, 301], 'B\'s CLI, its detached job and the job\'s child');
  assert.deepEqual(by(false), [100, 101, 102], 'A\'s too: they were there before their parent was set, so each is asked');
  t.calls.length = 0;
  await t.r.walk();
  assert.deepEqual(t.calls, [], 'nothing changed: no calls');
  t.r.viewed('B');
  await t.r.walk();
  assert.equal(t.views(), 1, 'the idle ends hear of it');
  assert.deepEqual(by(true), [100, 101, 102], 'A leaves view: each of its pids');
  assert.deepEqual(by(false), [200, 300, 301], 'B comes in: each of its pids, a child that inherited the background too');
  t.calls.length = 0;
  // a process new since the last walk, under a parent already in its state, inherited it: no call
  t.state.rows = [...TREE, row(103, 101)];
  await t.r.walk();
  assert.deepEqual(t.calls, [], 'a new child of A\'s shell, A in the background already');
  // a pid used again by another process is a new one
  t.state.rows = [...TREE.filter((x) => x.pid !== 301), row(301, 300, 'Mon Nov 30 12:05:00 2026')];
  await t.r.walk();
  assert.deepEqual(t.calls, [], 'its parent 300 was set before: inherited');
});

test('priority: hot and Synopia not in front, the session viewed last goes to the background too', async () => {
  const t = setup({ rows: TREE, roots: ROOTS });
  await t.r.walk();
  t.calls.length = 0;
  t.r.setHost({ thermal: 'serious', front: true });
  await t.r.walk();
  assert.deepEqual(t.calls, [], 'in front: the session in view keeps its priority');
  t.r.setHost({ front: false });
  await t.r.walk();
  assert.deepEqual(t.calls.map((c) => c[0]).sort(), [100, 101, 102].sort(), 'not in front and hot: A too');
  assert.ok(t.calls.every((c) => c[1] === true));
  t.calls.length = 0;
  t.r.setHost({ thermal: 'nominal' });
  await t.r.walk();
  assert.deepEqual(t.calls.map((c) => c[0]).sort(), [100, 101, 102].sort(), 'cooled: back');
  assert.ok(t.calls.every((c) => c[1] === false));
});

test('memory: each session\'s tree summed, rounded as shown, sent on a change; pressure by the sessions\' share or the kernel', async () => {
  const fp = new Map([[100, 300 * MiB], [101, 1500 * MiB], [102, 3 * MiB], [200, 250 * MiB], [300, 1 * MiB], [301, 2 * MiB]]);
  const t = setup({ rows: TREE, roots: ROOTS, fp, total: 8 * GiB });
  await t.r.sample();
  assert.equal(t.r.memOf('A'), shown(1803 * MiB));
  assert.equal(t.r.memOf('B'), 250 * MiB, '253 MB shows as 250 MB');
  assert.deepEqual(t.changed.sort(), ['A', 'B']);
  assert.equal(t.r.pressed, false, '2 GB of 8 GB');
  t.changed.length = 0;
  fp.set(102, 4 * MiB);
  await t.r.sample();
  assert.deepEqual(t.changed, [], 'a change the page wouldn\'t show sends nothing');
  fp.set(101, 3800 * MiB);
  await t.r.sample();
  assert.equal(t.r.pressed, true, 'above half of 8 GB');
  assert.deepEqual(t.pressure, [true]);
  const f = t.frames.at(-1) as MemoryFrame;
  assert.deepEqual([f.low, f.sid, f.bytes], [true, 'A', shown(4104 * MiB)], 'the largest session');
  assert.equal(f.total, shown(4104 * MiB + 253 * MiB));
  fp.set(101, 1500 * MiB);
  await t.r.sample();
  assert.equal(t.r.pressed, false);
  assert.deepEqual(t.frames.at(-1), { t: 'memory', low: false, total: shown(1803 * MiB + 253 * MiB), sid: null, bytes: null });
  t.r.setHost({ pressure: 'warning' });
  assert.equal(t.r.pressed, true, 'the kernel\'s warning');
  t.r.setHost({ pressure: 'normal' });
  assert.deepEqual(t.pressure, [true, false, true, false]);
  // a session whose process ended has no memory
  t.state.roots = [{ sid: 'A', pids: [100] }, { sid: 'B', pids: [] }];
  t.changed.length = 0;
  await t.r.sample();
  assert.equal(t.r.memOf('B'), null);
  assert.deepEqual(t.changed, ['B']);
});

test('the in-view session: the stored one until the page views one, by its current id', () => {
  const t = setup();
  assert.equal(t.r.inView, 'A');
  t.r.viewed('B');
  t.r.viewed('B');
  assert.equal(t.r.inView, 'B');
  assert.equal(t.views(), 1, 'the same view twice is one change');
});

test('hostOf: only the words the shell may send', () => {
  assert.deepEqual(hostOf(new URLSearchParams('pressure=warning&thermal=serious&front=0')), { pressure: 'warning', thermal: 'serious', front: false });
  assert.deepEqual(hostOf(new URLSearchParams('pressure=high&thermal=hot&front=yes')), {});
  assert.deepEqual(hostOf(new URLSearchParams('')), {});
});

test('shown: under 1 GB to 10 MB, above to a tenth of a GB', () => {
  assert.equal(shown(254 * MiB), 250 * MiB);
  assert.equal(shown(256 * MiB), 260 * MiB);
  assert.equal(shown(2.96 * GiB), 3 * GiB);
  assert.equal(shown(2.94 * GiB), Math.round(2.9 * GiB));
});
