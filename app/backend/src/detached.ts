// Detached runs (R7.1, R7.2, FR-BG-08, FR-BG-09; 2026-11-30, reworked 2026-12-01): the work one Bash call left
// running after it returned (`nohup … &`, `setsid`, a double fork), found again on every scan, so it shows in the
// session's background panel while it runs and survives Synopia's and Claude's restarts. 2026-12-01, the user, on
// seven cards named by a Playwright browser's and node's paths, each living seconds: "Doesn't it show some
// subprocesses of whatever is run? I don't think all those commands come explicitly from an agent."
// - Every Claude Code process Synopia starts for a session carries MARK=<session id> in its environment
//   (sdk.ts buildOptions); its children inherit it, and `nohup` and `&` keep it.
// - Each scan (SCAN_MS while Bash calls run, SLOW_SCAN_MS otherwise, below) lists the user's processes with the mark
//   (macos.ts procsWithEnv) and finds, for each marked one, its top: the ancestor whose parent is launchd (pid 1),
//   reached through marked processes and ones whose environment `ps` hides (shells, docs/macOS.md). Through this
//   daemon (the session's Claude Code, its Bash calls' shells, background shells and monitors are all under it), or
//   a process that shows an environment without the mark, it has none. An orphaned Claude Code is left out too.
// - Each top is a leftover of one Bash call of that session (the transcript's, Transcript.bashCalls), by lineage
//   first: a Bash call's shell leads a process group of its own, and what it starts stays in it after launchd
//   adopts it (docs/macOS.md, "A detached job's parent"). So a top whose group's leader still runs under this
//   daemon is still inside its running call, and is no leftover yet (that shell's start is kept while its group
//   lives); a top in the group of a run's member joins that run. Then by the start window and the mark: the call
//   of the session whose tool use started no later than the group's shell did (seen while it ran; else the top
//   itself) and that ended no earlier (WINDOW_SLACK_MS either side: `ps` gives whole seconds), the latest such
//   call when calls overlap. A top tied to no call isn't shown.
// - One run per Bash call, id `detached:<tool use id>`, named as the panel names a background shell: its
//   description, else its command. All the call's leftovers are its members. It counts only once the call is over
//   (rule 2: while the call or its background shell runs, nothing under it is detached), and only from MIN_LIFE_MS
//   after the call's end (rule 3), so a test run's helpers that live seconds never show and never reach Past.
// - A run lasts while any member does (by pid and start); a later top tied to it joins it. Its exit code is never
//   known (it isn't Synopia's child), so it "ended". After a restart the same call gives the same id.
// - Its view (R7.2) is a read-only terminal (terms.ts, no pty) with the tail of the file its top member's stdout
//   goes to (macos.ts stdoutOf), growing each FILE_MS while it runs. /dev/null, a pipe or a terminal is said instead.
// - Stop (R9.4): SIGTERM to every member and its children of the last scan, SIGKILL after STOP_KILL_MS to those
//   whose start is still the same.
// The owner of the runs; the publisher reads them (`of`) into the session's meta.
import { alive as isAlive, procsWithEnv, procStart, sameStart, signal as sendSignal, startMs, stdoutOf } from './macos.ts';
import type { Proc, Stdout } from './macos.ts';
import { outputSize, readOutput } from './task-output.ts';
import type { BashCall } from './transcript.ts';
import type { Term, Terms } from './terms.ts';
import type { Log } from './log.ts';

export const MARK = 'SYNOPIA_SESSION';
// The scan (2026-11-30, the resource plan, option A): every SCAN_MS while a session's Bash call started or ended
// in the last BUSY_MS, and at once on each (`bash`), as jobs start from Bash calls; else every SLOW_SCAN_MS.
export const SCAN_MS = 3000;
export const SLOW_SCAN_MS = 15_000;
export const BUSY_MS = 60_000;
// How long a leftover must outlive its Bash call to be a run (2026-12-01). A test run's browser, driver and workers
// exit within a few seconds of the run, when their parent's pipe closes or their own idle timer fires; a job that
// was meant to outlive the call (a server, a long measurement) runs for minutes. 30 s sits well past the first and
// costs the second one delay, inside BUSY_MS, so the fast scan shows it 30 to 33 s after the call ended.
export const MIN_LIFE_MS = 30_000;
export const WINDOW_SLACK_MS = 1000;
export const FILE_MS = 1000;
export const STOP_KILL_MS = 3000;
export const ENDED_KEPT = 10; // ended runs kept per session, newest
export const TAIL_BYTES = 64 * 1024; // what its view starts with
const READ_MAX = 1024 * 1024; // the most one look at its file reads
const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What the page gets (session meta `detached`): `description` and `cmd` its Bash call's, `pid` its top member's,
// `pids` its members that run; `out` where the top's stdout goes (macos.ts Stdout kind, null unknown), `path` the
// file's; `stopped` you stopped it.
export type DetachedMeta = { id: string; pid: number; pids: number[]; description: string; cmd: string; at: number; end: number | null; stopped: boolean; out: Stdout['kind'] | null; path: string | null };

type Member = { pid: number; pgid: number; start: string };
type Run = Omit<DetachedMeta, 'pids'> & { sid: string; members: Member[]; term: Term | null; pos: number; reading: boolean };

export type DetachedOptions = {
  list?: (name: string) => Promise<Proc[] | null>;
  calls?: (sid: string) => BashCall[]; // a session's Bash calls (Transcript.bashCalls)
  stdout?: (pid: number) => Promise<Stdout | null>;
  startOf?: (pid: number) => Promise<string | null>;
  alive?: (pid: number) => boolean;
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  now?: () => number;
  terms?: Terms;
  resolve?: (sid: string) => string; // an id the mark may hold (a placeholder's, a fork's old one) to the session's
  wanted?: (sid: string) => boolean; // an open session: others' runs aren't kept
  changed?: (sid: string) => void;
  isClaude?: (command: string) => boolean; // an orphaned Claude Code
  self?: number; // this daemon's pid: what runs under it isn't detached
  scanMs?: number; slowMs?: number; busyMs?: number; fileMs?: number; killMs?: number; // 0: no timer (tests call scan and readFiles)
  minLifeMs?: number;
  log?: Log;
};

export class Detached {
  private o: DetachedOptions;
  private runs = new Map<string, Run>(); // by id, in the order found
  private last: Proc[] = [];
  private shells = new Map<number, string>(); // process group -> the start of the Bash call's shell that leads it, seen while it ran
  private timers: NodeJS.Timeout[] = [];
  private scanning: Promise<void> | null = null;
  private next: NodeJS.Timeout | null = null; // the next scan
  private bashAt = -Infinity; // when a Bash call last started or ended
  private running = false;

  constructor(o: DetachedOptions = {}) {
    this.o = o;
  }

  start(): void {
    this.running = true;
    const file = this.o.fileMs ?? FILE_MS;
    if (file > 0) { const h = setInterval(() => void this.readFiles(), file); h.unref?.(); this.timers.push(h); }
    void this.scan().finally(() => this.schedule());
  }

  stop(): void {
    this.running = false;
    for (const h of this.timers) clearInterval(h);
    this.timers = [];
    if (this.next) clearTimeout(this.next);
    this.next = null;
  }

  // A session's Bash call started or ended: scan now, then at the fast pace for BUSY_MS.
  bash(): void {
    this.bashAt = (this.o.now ?? Date.now)();
    if (!this.running) return;
    void this.scan().finally(() => this.schedule());
  }

  // How long until the next scan: fast while a Bash call was seen lately, else slow.
  get pace(): number {
    const busy = (this.o.now ?? Date.now)() - this.bashAt < (this.o.busyMs ?? BUSY_MS);
    return busy ? this.o.scanMs ?? SCAN_MS : this.o.slowMs ?? SLOW_SCAN_MS;
  }

  private schedule(): void {
    if (this.next) clearTimeout(this.next);
    this.next = null;
    const ms = this.pace;
    if (!this.running || !(ms > 0) || this.o.scanMs === 0) return;
    this.next = setTimeout(() => { this.next = null; void this.scan().finally(() => this.schedule()); }, ms);
    this.next.unref?.();
  }

  // A session's runs, oldest first.
  of(sid: string): DetachedMeta[] {
    return [...this.runs.values()].filter((r) => r.sid === sid).map(metaOf);
  }

  // One look at the processes; scans don't overlap.
  scan(): Promise<void> {
    if (!this.scanning) this.scanning = this.scanOnce().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  private async scanOnce(): Promise<void> {
    const procs = await (this.o.list ?? ((n) => procsWithEnv(n)))(MARK);
    if (procs === null) return; // unknown: the next scan asks again
    this.last = procs;
    const now = (this.o.now ?? Date.now)();
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const self = this.o.self ?? process.pid;
    // The top a marked process belongs to: up through marked processes and those whose environment `ps` doesn't
    // show (a shell's), to launchd's child. Through this daemon, or a process that shows an environment without
    // the mark (the app, a terminal), it is none: still under what started it.
    const rootOf = (p: Proc): Proc | null => {
      let cur = p;
      for (let i = 0; i < 64; i++) {
        if (cur.pid === self) return null;
        if (cur.ppid === 1) return cur;
        const up = byPid.get(cur.ppid);
        if (!up || (up.env && up.value === null)) return null;
        cur = up;
      }
      return null;
    };
    // the tops, each with its session, oldest first
    const tops = new Map<number, { p: Proc; sid: string; at: number }>();
    for (const p of procs) {
      if (p.value === null || !SID.test(p.value)) continue;
      const root = rootOf(p);
      if (!root || tops.has(root.pid) || this.o.isClaude?.(root.command)) continue;
      const sid = this.o.resolve?.(p.value) ?? p.value;
      if (this.o.wanted && !this.o.wanted(sid)) continue;
      tops.set(root.pid, { p: root, sid, at: startMs(root.start) });
    }
    const touched = new Set<string>();
    const minLife = this.o.minLifeMs ?? MIN_LIFE_MS;
    const callsOf = new Map<string, BashCall[]>();
    const groupCall = new Map<string, string>(); // `<sid> <pgid>` -> the call a top in that group was tied to, this scan
    for (const { p, sid, at } of [...tops.values()].sort((a, b) => a.at - b.at)) {
      // lineage: its group's leader still runs under this daemon (a Bash call's shell, a background shell): inside a
      // running call. The shell's start is kept: it dates the call better than the top's own start does.
      const leader = p.pgid !== p.pid ? byPid.get(p.pgid) : undefined;
      if (leader && !rootOf(leader)) { this.shells.set(p.pgid, leader.start); continue; }
      const key = `${sid} ${p.pgid}`;
      const calls = callsOf.get(sid) ?? (callsOf.set(sid, this.o.calls?.(sid) ?? []), callsOf.get(sid) as BashCall[]);
      const joined = p.pgid !== p.pid ? [...this.runs.values()].find((r) => r.sid === sid && r.end === null && r.members.some((m) => m.pgid === p.pgid)) : undefined;
      const shell = this.shells.get(p.pgid), from = shell !== undefined ? startMs(shell) : at;
      const callId = groupCall.get(key) ?? joined?.id.slice('detached:'.length) ?? (Number.isFinite(from) ? windowCall(calls, from)?.id : undefined);
      if (!callId) continue;
      groupCall.set(key, callId);
      const id = `detached:${callId}`;
      const run = this.runs.get(id);
      const member = { pid: p.pid, pgid: p.pgid, start: p.start };
      if (run) {
        if (run.end === null && !run.members.some((m) => m.pid === p.pid && sameStart(m.start, p.start))) run.members.push(member);
        continue;
      }
      const call = calls.find((c) => c.id === callId);
      if (!call || call.end === null || now < call.end + minLife) continue; // still running, or not past the minimum life
      const r: Run = { id, sid, pid: p.pid, description: call.description, cmd: call.command, at: Number.isFinite(at) ? at : now, end: null, stopped: false,
        out: null, path: null, members: [member], term: null, pos: 0, reading: false };
      this.runs.set(id, r);
      touched.add(sid);
      this.o.log?.('detached.found', { sid, pid: p.pid });
      void this.findOutput(r);
    }
    // a shell's start is kept while anything of its group runs
    const groups = new Set(procs.map((p) => p.pgid));
    for (const g of this.shells.keys()) if (!groups.has(g)) this.shells.delete(g);
    // a run lasts while any member does (by pid and start): their marked children may come and go
    for (const r of this.runs.values()) {
      if (r.end !== null) continue;
      const before = r.members.length;
      r.members = r.members.filter((m) => { const p = byPid.get(m.pid); return p && sameStart(p.start, m.start); });
      if (r.members.length !== before) touched.add(r.sid);
      if (r.members.length) continue;
      r.end = now;
      this.o.log?.('detached.ended', { sid: r.sid, pid: r.pid, stopped: r.stopped });
      void this.endTerm(r);
    }
    this.prune(touched);
    for (const sid of touched) this.o.changed?.(sid);
  }

  // Where its top's stdout goes, once; a file opens its terminal with the file's last TAIL_BYTES.
  private async findOutput(r: Run): Promise<void> {
    const s = await (this.o.stdout ?? ((pid) => stdoutOf(pid)))(r.pid);
    if (!s) return;
    r.out = s.kind;
    r.path = s.kind === 'file' ? s.path : null;
    if (r.path && this.o.terms) {
      r.term = this.o.terms.open(r.id, null);
      const size = await outputSize(r.path);
      r.pos = size > TAIL_BYTES ? size - TAIL_BYTES : 0;
      await this.readFile(r, r.pos > 0);
      if (r.end !== null) r.term.end();
    }
    this.o.changed?.(r.sid);
  }

  // What the live runs' files gained since the last look.
  async readFiles(): Promise<void> {
    await Promise.all([...this.runs.values()].filter((r) => r.end === null && r.term).map((r) => this.readFile(r)));
  }

  private async readFile(r: Run, whole = false): Promise<void> {
    if (!r.path || !r.term || r.reading) return;
    r.reading = true;
    try {
      const size = await outputSize(r.path);
      if (size < 0) return;
      if (size < r.pos) r.pos = 0; // cut short and written again
      if (size === r.pos) return;
      const part = await readOutput(r.path, r.pos, Math.min(size, r.pos + READ_MAX), whole);
      if (!part) return;
      r.pos = part.to;
      r.term.push(part.text);
    } finally {
      r.reading = false;
    }
  }

  private async endTerm(r: Run): Promise<void> {
    if (!r.term) return;
    await this.readFile(r);
    r.term.end();
  }

  private prune(sids: Set<string>): void {
    for (const sid of sids) {
      const ended = [...this.runs.values()].filter((r) => r.sid === sid && r.end !== null).sort((a, b) => (b.end as number) - (a.end as number));
      for (const r of ended.slice(ENDED_KEPT)) this.runs.delete(r.id);
    }
  }

  // x, x in its view: SIGTERM to every member and its children (by the last scan), then SIGKILL after STOP_KILL_MS
  // to those still there with the same start. Checked first: each member's pid still names that process.
  async stopRun(sid: string, id: string): Promise<{ ok: true; sid: string } | { ok: false; error: string }> {
    const r = this.runs.get(id);
    const gone = { ok: false as const, error: 'That process isn\'t running any more.' };
    if (!r || r.sid !== sid || r.end !== null) return gone;
    const startOf = this.o.startOf ?? ((pid: number) => procStart(pid));
    const starts = await Promise.all(r.members.map((m) => startOf(m.pid)));
    if (starts.some((s) => s === null)) return { ok: false, error: 'Synopia couldn\'t check that process. Try again in a moment.' };
    const live = r.members.filter((m, i) => sameStart(starts[i] as string, m.start));
    if (!live.length) return gone;
    const tree = [...new Map(live.flatMap((m) => [{ pid: m.pid, start: m.start }, ...descendants(this.last, m.pid)]).map((k) => [k.pid, k])).values()];
    const sig = this.o.signal ?? sendSignal, alive = this.o.alive ?? isAlive;
    let sent = 0;
    for (const k of tree) { try { sig(k.pid, 'SIGTERM'); sent++; } catch { /* gone already */ } }
    if (!sent) return gone;
    r.stopped = true;
    this.o.log?.('detached.stop', { sid, pid: r.pid, members: live.length, processes: tree.length });
    this.o.changed?.(sid);
    const kill = async () => {
      for (const k of tree) {
        if (!alive(k.pid)) continue;
        const now = await startOf(k.pid);
        if (now && sameStart(now, k.start)) { try { sig(k.pid, 'SIGKILL'); } catch { /* gone */ } }
      }
      void this.scan();
    };
    const ms = this.o.killMs ?? STOP_KILL_MS;
    const h = setTimeout(() => void kill(), ms);
    h.unref?.();
    const look = setTimeout(() => void this.scan(), Math.min(300, ms));
    look.unref?.();
    return { ok: true, sid };
  }
}

const metaOf = (r: Run): DetachedMeta => ({ id: r.id, pid: r.pid, pids: r.members.map((m) => m.pid), description: r.description, cmd: r.cmd, at: r.at, end: r.end, stopped: r.stopped, out: r.out, path: r.path });

// The Bash call a top that started at `at` (ms, whole seconds) came from: the latest call that started no later
// and ended no earlier, WINDOW_SLACK_MS either side; one still running has no end yet.
export function windowCall(calls: BashCall[], at: number): BashCall | null {
  let best: BashCall | null = null;
  for (const c of calls) {
    if (c.start - WINDOW_SLACK_MS > at + 1000 || (c.end !== null && at > c.end + WINDOW_SLACK_MS)) continue;
    if (!best || c.start > best.start) best = c;
  }
  return best;
}

// The processes below `pid` in a listing, by their parents.
export function descendants(procs: Proc[], pid: number): { pid: number; start: string }[] {
  const out: { pid: number; start: string }[] = [];
  const todo = [pid];
  while (todo.length) {
    const p = todo.shift() as number;
    for (const c of procs) if (c.ppid === p && c.pid !== pid && !out.some((x) => x.pid === c.pid)) { out.push({ pid: c.pid, start: c.start }); todo.push(c.pid); }
  }
  return out;
}
