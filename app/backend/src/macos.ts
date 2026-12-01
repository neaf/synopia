// Process facts from macOS, all async: nothing here blocks the event loop (NFR-06). `ps` runs as
// `/bin/ps -o <field>= -p <pid>` under `LC_ALL=C TZ=UTC`; see docs/macOS.md#ps.
// Each probe tells a failure (timeout, spawn error: `null`) from "no such process" (`''` or 0), so a
// caller can try again instead of remembering a transient failure as a fact.
import { execFile, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

export const PS = '/bin/ps';
export const PS_TIMEOUT_MS = 2000;

export type PsOptions = { bin?: string; timeoutMs?: number };

// One `ps` field of one process: its text (trimmed), '' when no such process, null when `ps` failed.
export function ps(field: 'lstart' | 'tty' | 'ppid', pid: number, o: PsOptions = {}): Promise<string | null> {
  return new Promise((done) => {
    execFile(o.bin ?? PS, ['-o', `${field}=`, '-p', String(pid)], {
      env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: o.timeoutMs ?? PS_TIMEOUT_MS,
    }, (err, stdout) => {
      const out = String(stdout ?? '').trim();
      if (!err) return done(out);
      // ps exits 1 with nothing on stdout when the pid doesn't exist; a kill (timeout) or a spawn error is a failure.
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null };
      done(e.code === 1 && !e.killed && !e.signal && out === '' ? '' : null);
    });
  });
}

// A process's start time as `ps -o lstart=` prints it in the C locale and UTC
// ("Tue Nov  4 10:00:00 2026": a single-digit day is padded). '' no such process, null unknown.
// Kept as printed: the shell compares daemon.json's copy as a string (docs/Daemon files.md).
export const procStart = (pid: number, o?: PsOptions) => ps('lstart', pid, o);

// Two start strings for one moment: runs of spaces don't matter (the CLI's pid file and `ps` pad differently).
export function sameStart(a: string, b: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
  return squash(a) !== '' && squash(a) === squash(b);
}

// The controlling terminal (`ttys004`, `??` for none), '' no such process, null unknown.
export const ttyOf = (pid: number, o?: PsOptions) => ps('tty', pid, o);

// The parent pid, 0 no such process, null unknown.
export async function parentOf(pid: number, o?: PsOptions): Promise<number | null> {
  const out = await ps('ppid', pid, o);
  return out === null ? null : Number(out) || 0;
}

// Alive: signal 0 reaches it, or it exists under another user (EPERM).
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// One process; throws when it can't be signalled (gone, or not ours).
export function signal(pid: number, sig: NodeJS.Signals): void {
  process.kill(pid, sig);
}

// A whole process group (a child started `detached` leads its own); quiet when it is gone.
export function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    /* already gone */
  }
}

// ---------- processes by an environment variable (detached.ts, 2026-11-30) ----------

export const LSOF = '/usr/sbin/lsof';
const LIST_MAX = 64 * 1024 * 1024; // a listing with every environment is about 0.5 MB for 300 processes

// One run of a listing tool: its stdout, '' when it exits 1 with nothing on stdout (nothing matched),
// null on a timeout, a spawn error or any other exit.
function listing(bin: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((done) => {
    execFile(bin, args, { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: timeoutMs, maxBuffer: LIST_MAX }, (err, stdout) => {
      const out = String(stdout ?? '');
      if (!err) return done(out);
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null };
      done(e.code === 1 && !e.killed && !e.signal && out.trim() === '' ? '' : null);
    });
  });
}

// A process of this user. `start`: `ps -o lstart=` as printed (C locale, UTC); `command`: its arguments
// as `ps` shows them (a byte it can't print as `\ooo`); `env`: whether `ps -E` showed its environment
// (it shows none for a shell, docs/macOS.md); `value`: what `NAME=` is set to in it, null when unset or hidden;
// `pgid`: its process group (a Bash call's shell leads one, and what it starts stays in it, docs/macOS.md).
export type Proc = { pid: number; ppid: number; pgid: number; start: string; command: string; env: boolean; value: string | null };
export type ListOptions = { bin?: string; timeoutMs?: number; uid?: number };

const ENV_LINE = /^\s*(\d+) (.*)$/;
const PROC_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
const PG_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;

// Every process of this user, with what `name` is set to in its environment as it was at its exec: two `ps`
// runs (docs/macOS.md, "Processes by an environment variable"). `ps -wwxE -U <uid> -o pid=,command=` prints
// each process's arguments, then its environment, space-separated; `ps -wwx -U <uid> -o pid=,ppid=,pgid=,lstart=,command=`
// its parent, process group, start and arguments alone, so the variable is looked for only in what follows them. A process
// gone between the two runs has no environment. null when a run failed: unknown, ask again later.
export async function procsWithEnv(name: string, o: ListOptions = {}): Promise<Proc[] | null> {
  const bin = o.bin ?? PS, t = o.timeoutMs ?? PS_TIMEOUT_MS, uid = String(o.uid ?? process.getuid?.() ?? 0);
  const env = await listing(bin, ['-wwxE', '-U', uid, '-o', 'pid=,command='], t);
  if (env === null) return null;
  const plain = await listing(bin, ['-wwx', '-U', uid, '-o', 'pid=,ppid=,pgid=,lstart=,command='], t);
  if (plain === null) return null;
  const lines = new Map<number, string>();
  for (const l of env.split('\n')) {
    const m = ENV_LINE.exec(l);
    if (m) lines.set(Number(m[1]), m[2]);
  }
  const out: Proc[] = [];
  const re = new RegExp(`(?:^|\\s)${name.replace(/[^\w]/g, '')}=(\\S+)`);
  for (const l of plain.split('\n')) {
    const m = PG_LINE.exec(l);
    if (!m) continue;
    const pid = Number(m[1]), command = m[5], full = lines.get(pid);
    const rest = full !== undefined && full.startsWith(command) ? full.slice(command.length) : '';
    out.push({ pid, ppid: Number(m[2]), pgid: Number(m[3]), start: m[4], command, env: rest.trim() !== '', value: re.exec(rest)?.[1] ?? null });
  }
  return out;
}

// A process of this user with its arguments as `ps` shows them (a byte it can't print as `\ooo`, unvis).
export type CmdRow = { pid: number; ppid: number; start: string; command: string };

// Every process of this user with its parent, start and arguments: one `ps -wwx -U <uid> -o pid=,ppid=,lstart=,command=`
// (leftovers.ts matches a background task to its process by these). null when it failed (unknown).
export async function procCommands(o: ListOptions = {}): Promise<CmdRow[] | null> {
  const uid = String(o.uid ?? process.getuid?.() ?? 0);
  const out = await listing(o.bin ?? PS, ['-wwx', '-U', uid, '-o', 'pid=,ppid=,lstart=,command='], o.timeoutMs ?? PS_TIMEOUT_MS);
  return out === null ? null : parseCommands(out);
}

export function parseCommands(out: string): CmdRow[] {
  const rows: CmdRow[] = [];
  for (const l of out.split('\n')) {
    const m = PROC_LINE.exec(l);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3], command: m[4] });
  }
  return rows;
}

// ---------- process trees (reap.ts, 2026-11-30) ----------

// A process of this user as the tree listing gives it: `stat` is `ps -o stat=` (its first letter the state:
// `T` stopped, `Z` a zombie, docs/macOS.md "Process trees"), `start` its lstart as printed.
export type Row = { pid: number; ppid: number; stat: string; start: string };
const ROW_LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s*$/;
const treeArgs = (uid?: number) => ['-x', '-U', String(uid ?? process.getuid?.() ?? 0), '-o', 'pid=,ppid=,stat=,lstart='];

export function parseRows(out: string): Row[] {
  const rows: Row[] = [];
  for (const l of out.split('\n')) {
    const m = ROW_LINE.exec(l);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), stat: m[3], start: m[4] });
  }
  return rows;
}

// Every process of this user with its parent, state and start: one `ps -x -U <uid> -o pid=,ppid=,stat=,lstart=`.
// null when it failed (unknown).
export async function procRows(o: ListOptions = {}): Promise<Row[] | null> {
  const out = await listing(o.bin ?? PS, treeArgs(o.uid), o.timeoutMs ?? PS_TIMEOUT_MS);
  return out === null ? null : parseRows(out);
}

// The same, blocking: only for the crash exit, which has no event loop left to wait on.
export function procRowsSync(): Row[] | null {
  try {
    return parseRows(execFileSync(PS, treeArgs(), { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: PS_TIMEOUT_MS, maxBuffer: LIST_MAX }));
  } catch {
    return null;
  }
}

// A start as `ps -o lstart=` prints it under `TZ=UTC` ("Mon Nov 30 12:35:29 2026"), in ms; NaN when it isn't one.
export function startMs(lstart: string): number {
  const p = lstart.trim().split(/\s+/);
  return p.length === 5 ? Date.parse(`${p[1]} ${p[2]} ${p[4]} ${p[3]} UTC`) : NaN;
}

// `ps` shows a byte it can't print as `\` and three octal digits (vis(3)): the text with them as the bytes.
export function unvis(s: string): string {
  return s.replace(/\\([0-3][0-7]{2})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
}

// Where a process's stdout goes (`lsof -p <pid> -a -d 1 -Ftn`): a file by its path, /dev/null, a pipe, a
// terminal, another kind, or none open. null: unknown (no such process, lsof failed).
export type Stdout = { kind: 'file' | 'null' | 'pipe' | 'tty' | 'other' | 'none'; path: string };
export async function stdoutOf(pid: number, o: { bin?: string; timeoutMs?: number } = {}): Promise<Stdout | null> {
  const out = await listing(o.bin ?? LSOF, ['-p', String(pid), '-a', '-d', '1', '-Ftn'], o.timeoutMs ?? PS_TIMEOUT_MS);
  if (out === null || out === '') return null; // lsof exits 1 for no such process
  return parseStdout(out);
}

// lsof's field output: `p<pid>`, then for the descriptor `f1`, `t<type>` (REG, CHR, PIPE, unix, …), `n<name>`.
export function parseStdout(out: string): Stdout {
  const f: Record<string, string> = {};
  for (const l of out.split('\n')) if (l.length > 1 && 'ftn'.includes(l[0])) f[l[0]] = l.slice(1);
  if (f.f !== '1') return { kind: 'none', path: '' };
  const t = f.t ?? '', n = f.n ?? '';
  if (t === 'REG') return { kind: 'file', path: n };
  if (t === 'CHR' && n === '/dev/null') return { kind: 'null', path: n };
  if (t === 'CHR' && n.startsWith('/dev/tty')) return { kind: 'tty', path: n };
  if (t === 'PIPE' || t === 'FIFO') return { kind: 'pipe', path: '' };
  return { kind: 'other', path: n };
}

// ---------- memory and priority of processes (resources.ts, 2026-11-30) ----------

export const FOOTPRINT = '/usr/bin/footprint';
export const TASKPOLICY = '/usr/sbin/taskpolicy';
const FOOTPRINT_TIMEOUT_MS = 5000;

// One run of a tool whose output Synopia doesn't read: its exit code, or null on a timeout or a spawn error.
function exitOf(bin: string, args: string[], timeoutMs: number): Promise<number | null> {
  return new Promise((done) => {
    execFile(bin, args, { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: timeoutMs, maxBuffer: LIST_MAX }, (err) => {
      if (!err) return done(0);
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null };
      done(typeof e.code === 'number' && !e.killed && !e.signal ? e.code : null);
    });
  });
}

// The physical footprint of each pid, in bytes (docs/macOS.md "Memory of a process"): one
// `footprint -j <file> -f bytes --pid <pid> …`, its JSON read from `file` (it can't write to stdout). `--pid`, never
// `-p`: `-p` takes a number that names no process as a partial process name. A pid that is gone or not this
// user's is left out (exit 0 with the others, 66 when none was found: an empty map). null when it failed.
export async function footprints(pids: number[], file: string, o: { bin?: string; timeoutMs?: number; read?: (file: string) => Promise<string> } = {}): Promise<Map<number, number> | null> {
  const out = new Map<number, number>();
  if (!pids.length) return out;
  const code = await exitOf(o.bin ?? FOOTPRINT, ['-j', file, '-f', 'bytes', ...pids.flatMap((p) => ['--pid', String(p)])], o.timeoutMs ?? FOOTPRINT_TIMEOUT_MS);
  if (code === 66) return out;
  if (code !== 0) return null;
  let text: string;
  try {
    text = await (o.read ?? ((f) => readFile(f, 'utf8')))(file);
  } catch {
    return null;
  }
  return parseFootprint(text);
}

// footprint's JSON: `processes: [{pid, footprint, …}]`, footprint in units of `bytes per unit` (1 with `-f bytes`).
// null when it isn't that shape.
export function parseFootprint(text: string): Map<number, number> | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const o = j as { processes?: unknown; 'bytes per unit'?: unknown };
  if (!o || !Array.isArray(o.processes)) return null;
  const unit = typeof o['bytes per unit'] === 'number' && o['bytes per unit'] > 0 ? o['bytes per unit'] : 1;
  const out = new Map<number, number>();
  for (const p of o.processes as { pid?: unknown; footprint?: unknown }[]) {
    if (p && typeof p.pid === 'number' && typeof p.footprint === 'number') out.set(p.pid, p.footprint * unit);
  }
  return out;
}

// A running process into the background state (`taskpolicy -b -p <pid>`: lowest CPU priority, throttled disk and
// network I/O) or out of it (`-B`); per pid, its children keep theirs (docs/macOS.md "Background priority").
// true when it applied (again too: both are idempotent), false when the pid is gone or not ours (exit 70), null on a
// timeout or a spawn error.
export async function setBackground(pid: number, on: boolean, o: { bin?: string; timeoutMs?: number } = {}): Promise<boolean | null> {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const code = await exitOf(o.bin ?? TASKPOLICY, [on ? '-b' : '-B', '-p', String(pid)], o.timeoutMs ?? PS_TIMEOUT_MS);
  return code === null ? null : code === 0;
}

// Whether `pid` is `ancestor` or below it, walking at most `depth` parents. null when a step failed.
export async function descendsFrom(
  pid: number, ancestor: number, depth: number, parent: (pid: number) => Promise<number | null> = parentOf,
): Promise<boolean | null> {
  let p = pid;
  for (let i = 0; i < depth && p > 1; i++) {
    if (p === ancestor) return true;
    const next = await parent(p);
    if (next === null) return null;
    p = next;
  }
  return false;
}
