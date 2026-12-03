// The end of a process tree (reap.ts, FR-PRC-01..04): with fake processes the order (SIGCONT to the stopped,
// SIGTERM leaves first, SIGKILL after the grace to what kept its start), a pid used again, the crash exit and
// the orphans of a previous backend; with real processes the macOS facts (docs/macOS.md "Process trees") and
// a session's process whose stopped tree ends with it. Every real signal goes to a process this test started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { Reaper, treeOf } from '../src/reap.ts';
import type { Member } from '../src/reap.ts';
import { parseRows, procRows } from '../src/macos.ts';
import type { Proc, Row } from '../src/macos.ts';
import { orphansIn, endOrphans } from '../src/orphans.ts';
import { SessionProcess } from '../src/sdk.ts';
import type { QueryFn, QueryLike } from '../src/sdk.ts';
import { own, ownPid, endOwned } from './support/procs.ts';

const START = 'Mon Nov 30 10:00:00 2026', LATER = 'Mon Nov 30 11:00:00 2026';
const row = (pid: number, ppid: number, stat = 'S', start = START): Row => ({ pid, ppid, stat, start });

// A fake machine: a table of processes; a signal is recorded, and TERM or KILL takes a process away
// unless it ignores TERM. SIGTERM to a stopped one waits for its SIGCONT, as on macOS.
function machine(rows: Row[], o: { ignoresTerm?: number[]; respawn?: { parent: number; child: Row } } = {}) {
  const table = new Map(rows.map((r) => [r.pid, { ...r }]));
  const sent: [number, string][] = [];
  const pending = new Set<number>();
  const io = {
    list: async () => [...table.values()].map((r) => ({ ...r })),
    listSync: () => [...table.values()].map((r) => ({ ...r })),
    signal: (pid: number, sig: NodeJS.Signals) => {
      sent.push([pid, sig]);
      const r = table.get(pid);
      if (!r) return;
      if (sig === 'SIGCONT') { r.stat = 'S'; if (pending.has(pid)) table.delete(pid); return; }
      if (sig === 'SIGKILL') { table.delete(pid); return; }
      if (sig === 'SIGTERM') {
        if (o.ignoresTerm?.includes(pid)) return;
        if (r.stat.startsWith('T')) { pending.add(pid); return; }
        table.delete(pid);
      }
    },
    sleep: async () => {
      if (o.respawn && table.has(o.respawn.parent) && !table.has(o.respawn.child.pid)) table.set(o.respawn.child.pid, { ...o.respawn.child });
    },
  };
  return { io, sent, table };
}

// cli 10 > zsh 20 (a tool call's session leader) > yarn 30 > jest 40 > workers 41, 42; cli 10 > zsh 21 > sleep 50
const TREE = [row(1, 0), row(10, 9), row(20, 10, 'Ss'), row(30, 20), row(40, 30), row(41, 40), row(42, 40), row(21, 10, 'Ss'), row(50, 21), row(99, 1)];

test('reap: treeOf walks by parent, root first, depth by depth; a missing root is no tree', () => {
  const t = treeOf(TREE, 10);
  assert.deepEqual(t.map((m) => [m.pid, m.depth]), [[10, 0], [20, 1], [21, 1], [30, 2], [50, 2], [40, 3], [41, 4], [42, 4]]);
  assert.deepEqual(treeOf(TREE, 10, false).map((m) => m.pid), [20, 21, 30, 50, 40, 41, 42]);
  assert.deepEqual(treeOf(TREE, 77), []);
});

test('reap: SIGCONT to the stopped first, then SIGTERM leaves first, the root last; nothing left, no SIGKILL', async () => {
  const rows = TREE.map((r) => (r.pid === 10 || r.pid === 41 ? { ...r, stat: 'T' } : r));
  const m = machine(rows);
  const r = new Reaper(m.io, 300);
  const ended = await r.endTree(10);
  assert.deepEqual(ended, { n: 8, continued: 2, killed: 0 });
  const conts = m.sent.filter(([, s]) => s === 'SIGCONT').map(([p]) => p);
  const terms = m.sent.filter(([, s]) => s === 'SIGTERM').map(([p]) => p);
  assert.deepEqual(conts.sort(), [10, 41]);
  assert.ok(m.sent.findIndex(([, s]) => s === 'SIGTERM') > m.sent.findLastIndex(([, s]) => s === 'SIGCONT'), 'every SIGCONT before the first SIGTERM');
  assert.deepEqual(terms, [42, 41, 40, 50, 30, 21, 20, 10], 'deepest first');
  assert.ok(!m.sent.some(([, s]) => s === 'SIGKILL'));
  assert.ok(m.table.has(99), 'what is not in the tree gets nothing');
});

test('reap: SIGKILL after the grace to what is still there with its start, and to what it started since', async () => {
  const m = machine(TREE, { ignoresTerm: [40], respawn: { parent: 40, child: row(43, 40, 'S', LATER) } });
  const r = new Reaper(m.io, 300);
  const ended = await r.endTree(10);
  assert.equal(ended.killed, 1);
  const kills = m.sent.filter(([, s]) => s === 'SIGKILL').map(([p]) => p);
  assert.deepEqual(kills.sort(), [40, 43], 'jest, which ignored TERM, and the worker it started meanwhile');
});

test('reap: a pid used again by another process (another start) gets no signal', async () => {
  const m = machine([row(10, 9), row(20, 10)]);
  const r = new Reaper(m.io, 300);
  const taken = await r.take(10);
  m.table.set(20, row(20, 1, 'S', LATER)); // 20 ended and its pid went to another process
  m.table.delete(10);
  m.table.set(10, row(10, 1, 'S', LATER));
  const ended = await r.end(taken);
  assert.equal(ended.n, 0);
  assert.deepEqual(m.sent, []);
});

test('reap: settled waits for every end in flight; the crash exit signals the owned trees at once', async () => {
  const m = machine(TREE, { ignoresTerm: [50] });
  const r = new Reaper(m.io, 300);
  let over = false;
  void r.endTree(21).then(() => { over = true; });
  await r.settled();
  assert.equal(over, true);

  const m2 = machine(TREE.map((x) => (x.pid === 20 ? { ...x, stat: 'T' } : x)));
  const r2 = new Reaper(m2.io, 300);
  assert.equal(r2.endAllSync(), 0, 'nothing owned');
  r2.own(10);
  r2.own(10);
  assert.equal(r2.endAllSync(), 8);
  assert.deepEqual(m2.sent.filter(([, s]) => s === 'SIGCONT').map(([p]) => p), [20]);
  assert.equal(m2.sent.filter(([, s]) => s === 'SIGTERM')[0][0], 42, 'a deepest one first');
  r2.disown(10);
  assert.equal(r2.endAllSync(), 0);
});

// ---------- orphans of a previous backend ----------

const S1 = '11111111-1111-4111-8111-111111111111', S2 = '22222222-2222-4222-8222-222222222222';
const CLI = '/x/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude';
const proc = (pid: number, ppid: number, value: string | null, command: string, start = START): Proc => ({ pid, ppid, pgid: pid, start, command, env: true, value });

test('orphans: only the bundled CLI under launchd with a mark of our own sessions', () => {
  const procs = [
    proc(10, 1, S1, `${CLI} --output-format stream-json`), // the orphan
    proc(11, 500, S1, `${CLI} --output-format stream-json`), // a live backend's child
    proc(12, 1, S2, `${CLI} --output-format stream-json`), // another state folder's session
    proc(13, 1, S1, '/bin/sleep 60'), // a detached job, not Claude Code
    proc(14, 1, null, CLI), // no mark
    proc(15, 1, 'not-a-session', CLI),
  ];
  const found = orphansIn(procs, { isClaude: (c) => c.includes(CLI), ours: (s) => s === S1 });
  assert.deepEqual(found.map((p) => p.pid), [10]);
});

test('orphans: each one\'s tree ends as a session\'s does, logged with counts only', async () => {
  const m = machine([row(10, 1, 'T'), row(20, 10, 'Ss'), row(30, 20, 'T'), row(11, 500)]);
  const logs: [string, unknown][] = [];
  const out = await endOrphans({
    isClaude: (c) => c.includes(CLI), ours: (s) => s === S1,
    list: async () => [proc(10, 1, S1, CLI), proc(11, 500, S1, CLI)],
    reaper: new Reaper(m.io, 300), log: (e, f) => logs.push([e, f]),
  });
  assert.deepEqual(out, { cli: 1, n: 3, continued: 2, killed: 0 });
  assert.ok(m.table.has(11), 'a live backend\'s child stays');
  assert.deepEqual(logs, [['orphans.ended', { cli: 1, n: 3, continued: 2, killed: 0 }]]);
  // a listing that fails, or a pid that is another process by now: nothing
  const m2 = machine([row(10, 1, 'S', LATER)]);
  assert.deepEqual(await endOrphans({ isClaude: () => true, ours: () => true, list: async () => null, reaper: new Reaper(m2.io, 300) }), { cli: 0, n: 0, continued: 0, killed: 0 });
  assert.equal((await endOrphans({ isClaude: () => true, ours: () => true, list: async () => [proc(10, 1, S1, CLI)], reaper: new Reaper(m2.io, 300) })).cli, 0);
  assert.deepEqual(m2.sent, []);
});

// ---------- real processes (docs/macOS.md "Process trees") ----------

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-reap-')));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// gone, or a zombie its new parent (launchd) hasn't reaped yet
const gone = async (pid: number) => !alive(pid) || ((await procRows())?.find((x) => x.pid === pid)?.stat.startsWith('Z') ?? true);
const until = async (ok: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('macOS: ps shows a stopped process as T; SIGTERM ends it at once without a handler, and only once continued with one', async () => {
  assert.deepEqual(parseRows('  589     1 Ss   Mon Nov 30 13:36:21 2026    \n 6003  589 T+   Mon Nov  2 07:01:02 2026\nnoise\n'),
    [{ pid: 589, ppid: 1, stat: 'Ss', start: 'Mon Nov 30 13:36:21 2026' }, { pid: 6003, ppid: 589, stat: 'T+', start: 'Mon Nov  2 07:01:02 2026' }]);
  const stopped = async (pid: number) => (await procRows())?.find((r) => r.pid === pid)?.stat.startsWith('T') ?? false;
  try {
    // the default action: the kernel ends a stopped process on SIGTERM
    const plain = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    const plainExit = new Promise<string | null>((r) => plain.once('exit', (_code, sig) => r(sig)));
    await ownPid(plain.pid);
    process.kill(plain.pid as number, 'SIGSTOP');
    await until(() => stopped(plain.pid as number), 'state T');
    process.kill(plain.pid as number, 'SIGTERM');
    assert.equal(await plainExit, 'SIGTERM', 'no SIGCONT needed');
    // a handler (Claude Code, node, a shell's trap) runs only once the process is continued
    const dir = tmp();
    const handled = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => process.exit(7)); require('fs').writeFileSync('ready', ''); setInterval(() => {}, 1e6)`], { cwd: dir, stdio: 'ignore' });
    const handledExit = new Promise<number | null>((r) => handled.once('exit', (code) => r(code)));
    const pid = handled.pid as number;
    await ownPid(pid);
    await until(() => fs.existsSync(path.join(dir, 'ready')), 'its handler');
    process.kill(pid, 'SIGSTOP');
    await until(() => stopped(pid), 'state T');
    process.kill(pid, 'SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(alive(pid) && await stopped(pid), 'still there and stopped 300 ms after SIGTERM');
    process.kill(pid, 'SIGCONT');
    assert.equal(await handledExit, 7, 'its handler ran once continued');
  } finally {
    await endOwned(); // on a failure too: a stopped process never ends by itself
  }
});

// A pretend Claude Code for SessionProcess: the documented spawnClaudeCodeProcess runs it, as the SDK would
// run the CLI; it lives while its stdin is open. Its tree has the shape live run PG-1 saw: under the CLI a tool
// call's shell that leads a session and process group of its own (node's detached spawn), with children
// in that group, and a plain `&` job. The sh and node handle SIGTERM, as Claude Code does, so stopped they act
// on it only once continued. Its message stream ends when it exits.
const FAKE_CLI = `trap 'exit 0' TERM; node -e "process.on('SIGTERM',()=>process.exit(0));require('child_process').spawn('/bin/sh',['-c','sleep 60 & sleep 60; wait'],{detached:true,stdio:'ignore'});setInterval(()=>{},1e6)" & sleep 60 & cat; exit 0`;

function cliQuery(dir: string, pids: number[]): QueryFn {
  return ({ prompt, options }) => {
    const child = (options.spawnClaudeCodeProcess as NonNullable<Options['spawnClaudeCodeProcess']>)({
      command: '/bin/sh', args: ['-c', FAKE_CLI], cwd: dir, env: { ...process.env } as Record<string, string>, signal: new AbortController().signal,
    });
    pids.push((child as unknown as { pid: number }).pid);
    // the input's end closes its stdin, as the SDK does
    void (async () => { for await (const _ of prompt) { /* no message is sent */ } child.stdin.end(); })();
    const exit = new Promise<void>((r) => child.once('exit', () => r()));
    const q: QueryLike = { async *[Symbol.asyncIterator]() { await exit; }, close: () => { child.stdin.end(); } };
    return q;
  };
}

const events = { onMessage: () => {}, onExit: () => {}, canUseTool: async () => ({ behavior: 'deny' as const, message: 'no' }) };

async function stoppedTree(root: number, reaper: Reaper): Promise<Member[]> {
  let tree: Member[] = [];
  // each look owns what it saw, so the test's end finds the detached sh's tree after node is gone
  await until(async () => { tree = await reaper.take(root); own(tree); return tree.length >= 7; }, 'the whole tree: sh, node, its sh and two sleeps, a sleep, cat');
  for (const m of tree) process.kill(m.pid, 'SIGSTOP'); // the test's own processes
  await until(async () => (await reaper.take(root)).every((m) => m.stat.startsWith('T')), 'all of it stopped');
  return tree;
}

test('real: a session\'s stopped process tree ends with the session (close), nothing left', async () => {
  const reaper = new Reaper({}, 3000);
  const pids: number[] = [];
  const p = new SessionProcess({ cwd: tmp() }, events, cliQuery(tmp(), pids), reaper);
  try {
    await until(() => pids.length > 0, 'the spawn');
    const tree = await stoppedTree(pids[0], reaper);
    const t0 = Date.now();
    const r = await p.close();
    await reaper.settled();
    assert.ok(r && r.n === tree.length && r.continued === tree.length, 'every member was stopped and continued');
    assert.ok(Date.now() - t0 < 2500, 'SIGTERM after SIGCONT ended them, no SIGKILL grace');
    for (const m of tree) assert.ok(await gone(m.pid), `pid ${m.pid} is gone`);
  } finally {
    await endOwned();
  }
});

test('real: the idle end continues a stopped tree, and what the CLI leaves behind ends once it exits', async () => {
  const reaper = new Reaper({}, 3000);
  const pids: number[] = [];
  const p = new SessionProcess({ cwd: tmp() }, events, cliQuery(tmp(), pids), reaper);
  try {
    await until(() => pids.length > 0, 'the spawn');
    const tree = await stoppedTree(pids[0], reaper);
    p.end(); // its stdin closes: the pretend CLI ends on its own once continued, leaving its children to launchd
    await until(() => !alive(pids[0]), 'the CLI to exit');
    await reaper.settled();
    for (const m of tree) assert.ok(await gone(m.pid), `pid ${m.pid} is gone`);
  } finally {
    await endOwned();
  }
});
