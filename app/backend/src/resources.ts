// What the sessions cost the Mac, and what Synopia does about it (2026-11-30, the resource plan, options B and C;
// the user: "First let's optimize what we can in Synopia itself"). The one owner of:
// - the session in view (`inView`): the one the page viewed last (router.ts `view`), still when Synopia isn't the
//   front app, since you often wait on it from another app;
// - each session's processes: its Claude Code's tree (the pid sdk.ts spawned) and the trees of the detached jobs it
//   left (detached.ts), read with reap.ts's one tree reader (macos.ts procRows, treeOf) every TREE_MS;
// - each session's memory: the physical footprint of those processes summed (macos.ts footprints, one call over
//   every pid, every MEM_MS), in the session frame as `mem`, rounded to what the page shows;
// - memory pressure (`pressed`): the kernel's warning or critical level, which the shell reports (a dispatch
//   source), or the sessions together above half of the Mac's memory, since the kernel's level can come late;
//   the warning line's `memory` frame to every page;
// - background priority: `taskpolicy -b` for each process of a session not in view, `-B` for the one in view
//   (macos.ts setBackground), per pid, a new one too. At the shell's serious or critical thermal state while
//   Synopia isn't the front app, the session viewed last goes to the background as well: nobody looks at it,
//   and the fan says the Mac is hot.
// Under pressure the idle end shortens (session.ts idleTime) and the writer waits (writer.ts setPaused); main.ts
// wires both to `onPressure` and `onView`. Logs changes only.
import os from 'node:os';
import path from 'node:path';
import { footprints, procRows, sameStart, setBackground } from './macos.ts';
import type { Row } from './macos.ts';
import { treeOf } from './reap.ts';
import type { Log } from './log.ts';

export const TREE_MS = 5000;
export const MEM_MS = 15_000;
export const SHARE = 0.5; // the sessions above this share of the Mac's memory count as pressure

export type Kernel = 'normal' | 'warning' | 'critical';
export type Thermal = 'nominal' | 'fair' | 'serious' | 'critical';
// What the shell reports with each badge poll (server.ts): the kernel's memory pressure, the thermal state, and
// whether Synopia is the front app. A backend run in a browser (dev.sh) has no shell: normal, nominal, front.
export type Host = { pressure: Kernel; thermal: Thermal; front: boolean };
// The shell's report from the badge poll's query (server.ts): only the words it may send; the rest is left as it was.
export function hostOf(q: URLSearchParams): Partial<Host> {
  const out: Partial<Host> = {};
  const p = q.get('pressure'), t = q.get('thermal'), f = q.get('front');
  if (p === 'normal' || p === 'warning' || p === 'critical') out.pressure = p;
  if (t === 'nominal' || t === 'fair' || t === 'serious' || t === 'critical') out.thermal = t;
  if (f === '1' || f === '0') out.front = f === '1';
  return out;
}
export type MemoryFrame ={ t: 'memory'; low: boolean; total: number; sid: string | null; bytes: number | null };

export type ResourceOptions = {
  roots: () => { sid: string; pids: number[] }[]; // per open session: its Claude Code's pid and its live detached jobs'
  rows?: () => Promise<Row[] | null>;
  footprint?: (pids: number[]) => Promise<Map<number, number> | null>;
  background?: (pid: number, on: boolean) => Promise<boolean | null>;
  stateDir: string; // footprint's JSON goes to a file here
  totalMem?: number;
  firstView?: () => string | null; // the view stored at start (ui.current), until the page says
  resolve?: (sid: string) => string;
  changed?: (sid: string) => void; // its shown memory changed
  broadcast?: (frame: MemoryFrame) => void;
  onPressure?: (pressed: boolean) => void;
  onView?: () => void; // the session in view changed: idle ends count again
  treeMs?: number; memMs?: number; // 0: no timer (tests call walk and sample)
  log?: Log;
};

// What the page shows: under 1 GiB in MiB rounded to 10, else GiB to one decimal; the same rounding here, so a
// session's frame goes again only when its shown number changes.
export function shown(bytes: number): number {
  const MiB = 1024 * 1024, GiB = 1024 * MiB;
  return bytes < GiB ? Math.round(bytes / (10 * MiB)) * 10 * MiB : Math.round(Math.round(bytes / (GiB / 10)) * (GiB / 10));
}

type Applied = { start: string; bg: boolean; ppid: number };

export class Resources {
  private o: ResourceOptions;
  private view: string | null = null;
  private viewKnown = false;
  private hostNow: Host = { pressure: 'normal', thermal: 'nominal', front: true };
  private mem = new Map<string, number>(); // shown bytes per session with processes
  private trees = new Map<string, Row[]>(); // the last walk's processes per session
  private applied = new Map<number, Applied>(); // the priority set per pid, by its start
  private total = 0;
  private low = false;
  private timers: NodeJS.Timeout[] = [];
  private walking: Promise<void> | null = null;
  private sampling: Promise<void> | null = null;

  constructor(o: ResourceOptions) {
    this.o = o;
  }

  start(): void {
    const every = (ms: number, f: () => void) => { if (ms > 0) { const h = setInterval(f, ms); h.unref?.(); this.timers.push(h); } };
    every(this.o.treeMs ?? TREE_MS, () => void this.walk());
    every(this.o.memMs ?? MEM_MS, () => void this.sample());
    void this.sample();
  }

  stop(): void {
    for (const h of this.timers) clearInterval(h);
    this.timers = [];
  }

  // The session in view: the one viewed last (null before any), the stored one until then.
  get inView(): string | null {
    const v = this.viewKnown ? this.view : this.o.firstView?.() ?? null;
    return v && (this.o.resolve?.(v) ?? v);
  }

  // The page shows a session (router.ts `view`): its priority comes back, the others' goes.
  viewed(sid: string): void {
    const id = this.o.resolve?.(sid) ?? sid;
    if (this.viewKnown && this.view === id) return;
    this.viewKnown = true;
    this.view = id;
    this.o.onView?.();
    void this.walk();
  }

  get host(): Host {
    return this.hostNow;
  }

  // The shell's report (each badge poll): a change of pressure is weighed now, of heat or front app at the next walk now.
  setHost(h: Partial<Host>): void {
    const next = { ...this.hostNow, ...h };
    const before = this.hostNow;
    this.hostNow = next;
    if (next.pressure !== before.pressure || next.thermal !== before.thermal) this.o.log?.('resources.host', { pressure: next.pressure, thermal: next.thermal });
    if (next.pressure !== before.pressure) this.weigh();
    if (next.thermal !== before.thermal || next.front !== before.front) void this.walk();
  }

  // Memory is under pressure: the kernel says so, or the sessions hold more than SHARE of the Mac's memory.
  get pressed(): boolean {
    return this.low;
  }

  // A session's memory as shown (bytes), null with no process.
  memOf(sid: string): number | null {
    return this.mem.get(sid) ?? null;
  }

  // The warning line's frame: under pressure, what the sessions use and the largest one.
  frame(): MemoryFrame {
    let sid: string | null = null, bytes: number | null = null;
    for (const [s, b] of this.mem) if (bytes === null || b > bytes) { sid = s; bytes = b; }
    return { t: 'memory', low: this.low, total: shown(this.total), sid: this.low ? sid : null, bytes: this.low ? bytes : null };
  }

  // A session that is background: every one but the one in view; that one too while Synopia isn't in front and the Mac is hot.
  private background(sid: string): boolean {
    const hot = this.hostNow.thermal === 'serious' || this.hostNow.thermal === 'critical';
    return sid !== this.inView || (hot && !this.hostNow.front);
  }

  // One look at the trees, and each process's priority set where it changed. Walks don't overlap.
  walk(): Promise<void> {
    if (!this.walking) this.walking = this.walkOnce().finally(() => { this.walking = null; });
    return this.walking;
  }

  private async walkOnce(): Promise<void> {
    const rows = await (this.o.rows ?? (() => procRows()))();
    if (!rows) return; // unknown: the next walk asks again
    const trees = new Map<string, Row[]>();
    for (const { sid, pids } of this.o.roots()) {
      const seen = new Map<number, Row>();
      for (const pid of pids) for (const m of treeOf(rows, pid)) seen.set(m.pid, m);
      if (seen.size) trees.set(sid, [...seen.values()].filter((r) => !r.stat.startsWith('Z')));
    }
    this.trees = trees;
    await this.prioritise(trees);
  }

  private async prioritise(trees: Map<string, Row[]>): Promise<void> {
    const set = this.o.background ?? ((pid, on) => setBackground(pid, on));
    const live = new Set<number>(), now = new Set<number>(); // in the trees; set in this walk
    let changed = 0, failed = 0;
    for (const [sid, members] of trees) {
      const bg = this.background(sid);
      for (const r of members) { // parents before children (treeOf)
        live.add(r.pid);
        const was = this.applied.get(r.pid);
        const same = !!was && sameStart(was.start, r.start); // not a pid used again
        if (same && was.bg === bg) continue;
        // a process new since the last walk, under a parent set to the same state before it: it inherited that
        // state at its fork (docs/macOS.md "Background priority")
        const parent = this.applied.get(r.ppid);
        if (!same && parent && parent.bg === bg && live.has(r.ppid) && !now.has(r.ppid)) { this.applied.set(r.pid, { start: r.start, bg, ppid: r.ppid }); continue; }
        const ok = await set(r.pid, bg);
        if (ok === null) { failed++; continue; } // asked again at the next walk
        // false: gone, or not ours to change; kept so it isn't asked again
        this.applied.set(r.pid, { start: r.start, bg, ppid: r.ppid });
        if (ok) { now.add(r.pid); changed++; }
      }
    }
    for (const pid of [...this.applied.keys()]) if (!live.has(pid)) this.applied.delete(pid);
    if (changed || failed) this.o.log?.('resources.priority', { changed, failed });
  }

  // One footprint over every session's processes (a fresh walk first), summed per session.
  sample(): Promise<void> {
    if (!this.sampling) this.sampling = this.sampleOnce().finally(() => { this.sampling = null; });
    return this.sampling;
  }

  private async sampleOnce(): Promise<void> {
    await this.walk();
    const pids = [...this.trees.values()].flatMap((t) => t.map((r) => r.pid));
    const file = path.join(this.o.stateDir, 'footprint.json');
    const fp = pids.length ? await (this.o.footprint ?? ((p) => footprints(p, file)))(pids) : new Map<number, number>();
    if (!fp) return; // unknown: kept as it was
    const sids = new Set([...this.mem.keys(), ...this.trees.keys()]);
    let total = 0;
    for (const sid of sids) {
      const members = this.trees.get(sid) ?? [];
      const sum = members.reduce((n, r) => n + (fp.get(r.pid) ?? 0), 0);
      total += sum;
      const next = members.length ? shown(sum) : null;
      if (next === (this.mem.get(sid) ?? null)) continue;
      if (next === null) this.mem.delete(sid);
      else this.mem.set(sid, next);
      this.o.changed?.(sid);
    }
    const was = shown(this.total);
    this.total = total;
    this.weigh(shown(total) !== was);
  }

  // Pressure from the kernel's level and the sessions' share; the frame goes on a change, or when the line shows
  // and its numbers moved.
  private weigh(moved = false): void {
    const limit = (this.o.totalMem ?? os.totalmem()) * SHARE;
    const low = this.hostNow.pressure !== 'normal' || this.total > limit;
    if (low !== this.low) {
      this.low = low;
      this.o.log?.('resources.pressure', { on: low, kernel: this.hostNow.pressure, mb: Math.round(this.total / 1048576) });
      this.o.onPressure?.(low);
      this.o.broadcast?.(this.frame());
    } else if (low && moved) this.o.broadcast?.(this.frame());
  }
}
