// The processes a test starts, ended whatever the test's outcome. A test file that starts a process tree
// imports this, owns each tree it sees (`own`), and its `after` hook ends what is still there: SIGCONT first,
// so a stopped one can die, then SIGKILL, to the owned processes and whatever runs under them now. Every
// process is matched by pid and start, so a pid used again by another process is never signalled.
// With SYNOPIA_TEST_LEDGER set (app/check.sh) each owned process is also written there, a line of pid and
// start, for the leak guard (test/end/leaks.test.ts) after the whole suite.
// Importing it drops SYNOPIA_SESSION from this process's environment: a test run inside a Synopia session
// must never mark its processes as that session's (docs/macOS.md "Processes by an environment variable").
import { after } from 'node:test';
import fs from 'node:fs';
import { procRows, sameStart } from '../../src/macos.ts';
import type { Row } from '../../src/macos.ts';
import { treeOf } from '../../src/reap.ts';

delete process.env.SYNOPIA_SESSION;

const owned = new Map<number, string>();
const ledger = process.env.SYNOPIA_TEST_LEDGER;

// Owns these processes (a tree as `Reaper.take` gives it, or rows of a listing).
export function own(members: { pid: number; start: string }[]): void {
  const fresh = members.filter((m) => m.pid > 1 && m.pid !== process.pid && owned.get(m.pid) !== m.start);
  for (const m of fresh) owned.set(m.pid, m.start);
  if (ledger && fresh.length) fs.appendFileSync(ledger, fresh.map((m) => `${m.pid} ${m.start}\n`).join(''));
}

// Owns a process by pid alone: its start is read now. For a child this test just spawned.
export async function ownPid(pid: number | undefined): Promise<void> {
  if (!pid) return;
  const r = (await procRows())?.find((x) => x.pid === pid);
  if (r) own([r]);
}

// SIGCONT, then SIGKILL, to these processes and their descendants now, those that kept their start.
// Returns how many were signalled.
export function endRows(rows: Row[], members: Map<number, string>): number {
  const by = new Map(rows.map((r) => [r.pid, r]));
  const live = [...members].filter(([pid, start]) => { const r = by.get(pid); return r && !r.stat.startsWith('Z') && sameStart(r.start, start); });
  const doomed = new Set(live.flatMap(([pid]) => treeOf(rows, pid).filter((m) => !m.stat.startsWith('Z')).map((m) => m.pid)));
  doomed.delete(process.pid);
  for (const pid of doomed) try { process.kill(pid, 'SIGCONT'); } catch { /* gone */ }
  for (const pid of doomed) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  return doomed.size;
}

// Ends every owned process still there (a test's `finally`, and this file's `after`).
export async function endOwned(): Promise<number> {
  if (!owned.size) return 0;
  const rows = await procRows();
  const n = rows ? endRows(rows, owned) : 0;
  owned.clear();
  return n;
}

after(endOwned);
