// Detached processes (R7.1, R7.2, FR-BG-08, 2026-11-30): what Claude started to outlive its own Bash
// call (`nohup … &`, `setsid`, a double fork), found again on every scan, so it shows in the session's
// background panel while it runs and survives Synopia's and Claude's restarts.
// - Every Claude Code process Synopia starts for a session carries MARK=<session id> in its environment
//   (sdk.ts buildOptions); its children inherit it, and `nohup` and `&` keep it.
// - Each scan (SCAN_MS while Bash calls run, SLOW_SCAN_MS otherwise, below) lists the user's processes with the mark (macos.ts procsWithEnv) and finds, for each
//   marked one, its top-level job: the ancestor whose parent is launchd (pid 1), reached through marked
//   processes and ones whose environment `ps` hides (shells, docs/macOS.md). While its Bash call runs, a job is
//   under the call's shell, the CLI and this daemon; the session's own Claude Code, its tool calls' shells,
//   background shells and monitors are all under this daemon. So one that ended within its own Bash call
//   never shows, and a detached job's children are the job, not runs of their own. An orphaned Claude Code
//   (its command is the bundled CLI) is left out too.
// - A run's id is `detached:<pid>:<start ms>`: a pid used again later is another run. It lasts while that
//   process does (its marked children may come and go); its exit code is never known (it isn't Synopia's
//   child), so it "ended". A job found again after a restart needs a marked process in it at that scan:
//   a shell that runs only builtins, its environment hidden, isn't found.
// - Its view (R7.2) is a read-only terminal (terms.ts, no pty) with the tail of the file its stdout goes to
//   (macos.ts stdoutOf), growing each FILE_MS while it runs. /dev/null, a pipe or a terminal is said instead.
// - Stop (R9.4): SIGTERM to it and its children of the last scan, SIGKILL after STOP_KILL_MS to those whose
//   start is still the same.
// The owner of the runs; the publisher reads them (`of`) into the session's meta.
import { alive as isAlive, procsWithEnv, procStart, sameStart, signal as sendSignal, startMs, stdoutOf, unvis } from './macos.ts';
import type { Proc, Stdout } from './macos.ts';
import { outputSize, readOutput } from './task-output.ts';
import type { Term, Terms } from './terms.ts';
import type { Log } from './log.ts';

export const MARK = 'SYNOPIA_SESSION';
// The scan (2026-11-30, the resource plan, option A): every SCAN_MS while a session's Bash call started or ended
// in the last BUSY_MS, and at once on each (`bash`), as jobs start from Bash calls; else every SLOW_SCAN_MS.
export const SCAN_MS = 3000;
export const SLOW_SCAN_MS = 15_000;
export const BUSY_MS = 60_000;
export const FILE_MS = 1000;
export const STOP_KILL_MS = 3000;
export const ENDED_KEPT = 10; // ended runs kept per session, newest
export const TAIL_BYTES = 64 * 1024; // what its view starts with
const READ_MAX = 1024 * 1024; // the most one look at its file reads
const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What the page gets (session meta `detached`): `out` where its stdout goes (macos.ts Stdout kind, null
// unknown), `path` the file's; `stopped` you stopped it.
export type DetachedMeta = { id: string; pid: number; cmd: string; at: number; end: number | null; stopped: boolean; out: Stdout['kind'] | null; path: string | null };

type Run = DetachedMeta & { sid: string; start: string; term: Term | null; pos: number; reading: boolean };

export type DetachedOptions = {
  list?: (name: string) => Promise<Proc[] | null>;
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
  log?: Log;
};

export class Detached {
  private o: DetachedOptions;
  private runs = new Map<string, Run>(); // by id, in the order found
  private last: Proc[] = [];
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
    // The top-level job a marked process belongs to: up through marked processes and those whose environment
    // `ps` doesn't show (a shell's), to launchd's child. Through this daemon, or a process that shows an
    // environment without the mark (the app, a terminal), it is none: still under what started it.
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
    const touched = new Set<string>();
    for (const p of procs) {
      if (p.value === null || !SID.test(p.value)) continue;
      const root = rootOf(p);
      if (!root || this.o.isClaude?.(root.command)) continue;
      const sid = this.o.resolve?.(p.value) ?? p.value;
      if (this.o.wanted && !this.o.wanted(sid)) continue;
      const at = startMs(root.start);
      const id = `detached:${root.pid}:${Number.isFinite(at) ? at : 0}`;
      if (this.runs.has(id)) continue;
      const run: Run = { id, sid, pid: root.pid, start: root.start, cmd: unvis(root.command), at: Number.isFinite(at) ? at : now, end: null, stopped: false,
        out: null, path: null, term: null, pos: 0, reading: false };
      this.runs.set(id, run);
      touched.add(sid);
      this.o.log?.('detached.found', { sid, pid: root.pid });
      void this.findOutput(run);
    }
    // a run lasts while its process does (by pid and start): its marked children may come and go
    for (const r of this.runs.values()) {
      const p = byPid.get(r.pid);
      if (r.end !== null || (p && sameStart(p.start, r.start))) continue;
      r.end = now;
      touched.add(r.sid);
      this.o.log?.('detached.ended', { sid: r.sid, pid: r.pid, stopped: r.stopped });
      void this.endTerm(r);
    }
    this.prune(touched);
    for (const sid of touched) this.o.changed?.(sid);
  }

  // Where its stdout goes, once; a file opens its terminal with the file's last TAIL_BYTES.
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

  // x, x in its view: SIGTERM to it and its children (by the last scan), then SIGKILL after STOP_KILL_MS to
  // those still there with the same start. Checked first: the pid still names the run's process.
  async stopRun(sid: string, id: string): Promise<{ ok: true; sid: string } | { ok: false; error: string }> {
    const r = this.runs.get(id);
    const gone = { ok: false as const, error: 'That process isn\'t running any more.' };
    if (!r || r.sid !== sid || r.end !== null) return gone;
    const start = await (this.o.startOf ?? ((pid) => procStart(pid)))(r.pid);
    if (start === null) return { ok: false, error: 'Synopia couldn\'t check that process. Try again in a moment.' };
    if (!sameStart(start, r.start)) return gone;
    const tree = [{ pid: r.pid, start: r.start }, ...descendants(this.last, r.pid)];
    const sig = this.o.signal ?? sendSignal, alive = this.o.alive ?? isAlive;
    try {
      sig(r.pid, 'SIGTERM');
    } catch {
      return gone;
    }
    for (const k of tree.slice(1)) { try { sig(k.pid, 'SIGTERM'); } catch { /* gone already */ } }
    r.stopped = true;
    this.o.log?.('detached.stop', { sid, pid: r.pid, children: tree.length - 1 });
    this.o.changed?.(sid);
    const kill = async () => {
      for (const k of tree) {
        if (!alive(k.pid)) continue;
        const now = await (this.o.startOf ?? ((pid) => procStart(pid)))(k.pid);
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

const metaOf = (r: Run): DetachedMeta => ({ id: r.id, pid: r.pid, cmd: r.cmd, at: r.at, end: r.end, stopped: r.stopped, out: r.out, path: r.path });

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
