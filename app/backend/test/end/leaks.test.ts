// The leak guard: run by app/check.sh after the whole backend suite, it finds no process the suite started
// still alive. Two ways to know one: the ledger (SYNOPIA_TEST_LEDGER, each process a test owned through
// test/support/procs.ts, by pid and start), and the run's tag (SYNOPIA_TEST_RUN=<check.sh's pid>, in the
// environment of everything the suite started, seen with `ps -E` where it shows environments: not for shells,
// not inside the Bash tool's sandbox, docs/macOS.md). What it finds it lists, ends (SIGCONT, then SIGKILL:
// the suite's own) and fails on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { procCommands, procRows, procsWithEnv, sameStart } from '../../src/macos.ts';
import { endRows } from '../support/procs.ts';

const run = process.env.SYNOPIA_TEST_RUN, ledger = process.env.SYNOPIA_TEST_LEDGER;

test('no process the backend suite started is still alive', { skip: !run && !ledger && 'not run by app/check.sh' }, async () => {
  // a daemon a test stopped may take a moment to exit: up to 5 s for the listing to come clean
  let found = await leftAlive();
  for (const end = Date.now() + 5000; found.alive.length && Date.now() < end; found = await leftAlive()) await new Promise((r) => setTimeout(r, 200));
  const { rows, alive } = found;
  const cmds = new Map(((await procCommands()) ?? []).map((c) => [c.pid, c.command]));
  const names = alive.map(([pid]) => `${pid} ${cmds.get(pid) ?? '?'}`);
  if (alive.length) endRows(rows, new Map(alive));
  assert.deepEqual(names, [], 'left alive by the suite (now ended)');
});

async function leftAlive() {
  const rows = await procRows();
  assert.ok(rows, 'ps listed the processes');
  const by = new Map(rows.map((r) => [r.pid, r]));
  // this guard and what runs it carry the tag too
  const mine = new Set<number>();
  for (let p: number | undefined = process.pid; p && p > 1 && !mine.has(p); p = by.get(p)?.ppid) mine.add(p);
  const left = new Map<number, string>();
  if (ledger && fs.existsSync(ledger)) {
    for (const l of fs.readFileSync(ledger, 'utf8').split('\n')) {
      const m = /^(\d+) (.+)$/.exec(l);
      if (m) left.set(Number(m[1]), m[2]);
    }
  }
  if (run) for (const p of (await procsWithEnv('SYNOPIA_TEST_RUN')) ?? []) if (p.value === run && !mine.has(p.pid)) left.set(p.pid, p.start);
  for (const p of mine) left.delete(p);
  const alive = [...left].filter(([pid, start]) => { const r = by.get(pid); return r && !r.stat.startsWith('Z') && sameStart(r.start, start); });
  return { rows, alive };
}
