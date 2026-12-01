// The end of a process tree Synopia started (FR-PRC-01..03, 2026-11-30): a session's Claude Code with its
// tool calls' shells and everything under them, and the command of a `!` run or a credential refresh in its
// pty. The CLI starts each Bash tool command as a session leader with its own process group (live run PG-1,
// docs/Claude Code terminals.md "Process groups of a session's process"), so no one group holds the tree:
// it is walked by parent pid (macos.ts procRows) and taken while its root still lives, so a child the root
// leaves behind is still known by pid and start once launchd adopts it. Then:
// - SIGCONT to each process in state T (stopped: SIGSTOP, Ctrl-Z, SIGTTIN), which acts on no SIGTERM
//   until it is continued (docs/macOS.md "Process trees");
// - SIGTERM to every process, leaves first (jest's workers before jest, jest before yarn, yarn before the
//   shell), so no parent sees a child die and starts another;
// - after GRACE_MS, SIGKILL to each that is still there with the same start (a pid used again is another
//   process), and to what it started meanwhile.
// What left the tree before it was taken (a `nohup … &` whose Bash call ended: a detached run, detached.ts)
// is not in it, and stays. The one owner of the ends in flight: the daemon waits for them (`settled`)
// before it exits. Logs nothing itself; callers log counts.
import { procRows, procRowsSync, sameStart, signal as sendSignal } from './macos.ts';
import type { Row } from './macos.ts';

export const GRACE_MS = 3000;
const POLL_MS = 100;

// A member of a tree, with its depth below the root (the root is 0).
export type Member = Row & { depth: number };
// What one end did: `n` processes in the tree, `continued` of them were stopped, `killed` needed SIGKILL.
export type Ended = { n: number; continued: number; killed: number };

export type ReapIo = {
  list?: () => Promise<Row[] | null>;
  listSync?: () => Row[] | null;
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
};

const stopped = (r: Row) => r.stat.startsWith('T');
const zombie = (r: Row) => r.stat.startsWith('Z');

// `root` and everything below it in a listing, the root first; [] when the root isn't in it. Without
// `withRoot`, its descendants only. Any listing with pid and parent (leftovers.ts walks one with commands).
export function treeOf<R extends { pid: number; ppid: number } = Row>(rows: R[], root: number, withRoot = true): (R & { depth: number })[] {
  const top = rows.find((r) => r.pid === root);
  if (!top) return [];
  const kids = new Map<number, R[]>();
  for (const r of rows) if (r.pid !== r.ppid) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const out: (R & { depth: number })[] = [{ ...top, depth: 0 }];
  const seen = new Set([root]);
  for (let i = 0; i < out.length; i++) {
    for (const c of kids.get(out[i].pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      out.push({ ...c, depth: out[i].depth + 1 });
    }
  }
  return withRoot ? out : out.slice(1);
}

export class Reaper {
  private io: Required<ReapIo>;
  private graceMs: number;
  private inFlight = new Set<Promise<unknown>>();
  private roots = new Set<number>();

  constructor(io: ReapIo = {}, graceMs = GRACE_MS) {
    this.io = {
      list: io.list ?? (() => procRows()),
      listSync: io.listSync ?? procRowsSync,
      signal: io.signal ?? ((pid, sig) => { try { sendSignal(pid, sig); } catch { /* gone */ } }),
      sleep: io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), // an end in flight holds the process up
    };
    this.graceMs = graceMs;
  }

  // The tree under `root` now (the root first), [] when it is gone or `ps` failed.
  async take(root: number | null, withRoot = true): Promise<Member[]> {
    if (!root || root <= 1) return [];
    const rows = await this.io.list();
    return rows ? treeOf(rows, root, withRoot) : [];
  }

  // SIGCONT to the stopped members, so a SIGTERM to come (or their own exit, when their parent ends them) acts.
  continueStopped(members: Member[]): number {
    const t = members.filter(stopped);
    for (const m of t) this.io.signal(m.pid, 'SIGCONT');
    return t.length;
  }

  // Ends a taken tree as above. `graceMs` overrides the default for one end.
  end(members: Member[], graceMs = this.graceMs): Promise<Ended> {
    return this.track(this.ending(members, graceMs));
  }

  // Takes the tree under `root` and ends it.
  endTree(root: number | null, graceMs = this.graceMs): Promise<Ended> {
    return this.track(this.take(root).then((t) => this.ending(t, graceMs)));
  }

  // An end the daemon waits for before it exits (`settled`).
  track<T>(p: Promise<T>): Promise<T> {
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p)).catch(() => {});
    return p;
  }

  // Every end in flight is over (the daemon's last wait before it exits).
  async settled(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  // The roots of the trees that live now (a session's Claude Code, a pty's command), for the crash exit.
  own(pid: number): void { if (pid > 1) this.roots.add(pid); }
  disown(pid: number): void { this.roots.delete(pid); }

  // The crash exit: no time to wait, so one blocking listing, then SIGCONT and SIGTERM to every owned tree,
  // leaves first; a backend that starts next ends a Claude Code left over (orphans.ts). Returns how many
  // processes were signalled.
  endAllSync(): number {
    if (!this.roots.size) return 0;
    const rows = this.io.listSync();
    if (!rows) return 0;
    const t = [...this.roots].flatMap((root) => treeOf(rows, root)).filter((m) => !zombie(m));
    this.continueStopped(t);
    for (const m of leavesFirst(t)) this.io.signal(m.pid, 'SIGTERM');
    return t.length;
  }

  private async ending(taken: Member[], graceMs: number): Promise<Ended> {
    if (!taken.length) return { n: 0, continued: 0, killed: 0 };
    // checked again first: a member that ended since it was taken may have given its pid to another process
    const now = await this.io.list();
    const members = now ? still(now, taken) : taken.filter((m) => !zombie(m));
    if (!members.length) return { n: 0, continued: 0, killed: 0 };
    const continued = this.continueStopped(members);
    for (const m of leavesFirst(members)) this.io.signal(m.pid, 'SIGTERM');
    let left = members;
    for (let waited = 0; left.length && waited < graceMs; waited += POLL_MS) {
      await this.io.sleep(Math.min(POLL_MS, graceMs - waited));
      const rows = await this.io.list();
      if (rows) left = still(rows, left);
    }
    if (!left.length) return { n: members.length, continued, killed: 0 };
    // what is still there, and anything it started since the tree was taken
    const rows = await this.io.list();
    const last = rows ? still(rows, left) : left;
    const more = rows ? last.flatMap((m) => treeOf(rows, m.pid, false)) : [];
    const doomed = [...new Map([...last, ...more].map((m) => [m.pid, m])).values()].filter((m) => !zombie(m));
    for (const m of leavesFirst(doomed)) this.io.signal(m.pid, 'SIGKILL');
    return { n: members.length, continued, killed: last.length };
  }
}

// Deepest first; among equals, the later found.
function leavesFirst(members: Member[]): Member[] {
  return members.map((m, i) => ({ m, i })).sort((a, b) => b.m.depth - a.m.depth || b.i - a.i).map((x) => x.m);
}

// The members a new listing still has, by pid and start, zombies left out.
function still(rows: Row[], members: Member[]): Member[] {
  const by = new Map(rows.map((r) => [r.pid, r]));
  return members.flatMap((m) => {
    const r = by.get(m.pid);
    return r && !zombie(r) && sameStart(r.start, m.start) ? [{ ...m, stat: r.stat }] : [];
  });
}

// The daemon's: every session's process, `!` run and credential refresh ends through it.
export const reaper = new Reaper();
