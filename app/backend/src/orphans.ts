// A previous backend's Claude Code left running (FR-PRC-04, 2026-11-30): a backend that was SIGKILLed, that
// crashed (its crash exit sends SIGTERM only, reap.ts endAllSync), or whose SIGTERM a stopped CLI didn't act on.
// Once at start, before any session's process: every process of this user whose parent is launchd (pid 1),
// whose command is the bundled CLI (sdk.ts bundledCli) and whose environment carries the session mark
// (detached.ts MARK) with the id of a session in this state folder's open list is one. A live backend's Claude Code is that backend's child, never
// launchd's, so none of them is taken. Each one's tree ends as a session's does (reap.ts): SIGCONT to what is
// stopped, SIGTERM leaves first, SIGKILL after 3 s. Its session resumes from its transcript on its next
// message, as after any restart. Logged with counts only.
import { procsWithEnv, sameStart } from './macos.ts';
import type { Proc } from './macos.ts';
import { MARK } from './detached.ts';
import { reaper as theReaper } from './reap.ts';
import type { Reaper } from './reap.ts';
import type { Log } from './log.ts';

const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OrphanOptions = {
  isClaude: (command: string) => boolean; // the bundled CLI's command line
  ours: (sid: string) => boolean; // a session of this state folder's open list: another folder's (a test's) is left alone
  list?: (name: string) => Promise<Proc[] | null>;
  reaper?: Reaper;
  log?: Log;
};
export type OrphansEnded = { cli: number; n: number; continued: number; killed: number };

// The orphans in one listing.
export function orphansIn(procs: Proc[], o: Pick<OrphanOptions, 'isClaude' | 'ours'>): Proc[] {
  return procs.filter((p) => p.ppid === 1 && p.value !== null && SID.test(p.value) && o.ours(p.value) && o.isClaude(p.command));
}

export async function endOrphans(o: OrphanOptions): Promise<OrphansEnded> {
  const reaper = o.reaper ?? theReaper;
  const out: OrphansEnded = { cli: 0, n: 0, continued: 0, killed: 0 };
  const procs = await (o.list ?? ((n) => procsWithEnv(n)))(MARK);
  if (!procs) return out;
  const found = orphansIn(procs, o);
  await Promise.all(found.map(async (p) => {
    const tree = await reaper.take(p.pid);
    if (!tree.length || tree[0].ppid !== 1 || !sameStart(tree[0].start, p.start)) return; // gone, or another process now
    const r = await reaper.end(tree);
    out.cli++;
    out.n += r.n;
    out.continued += r.continued;
    out.killed += r.killed;
  }));
  if (found.length) o.log?.('orphans.ended', out);
  return out;
}
