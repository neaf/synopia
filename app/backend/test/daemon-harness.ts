// A real daemon (src/main.ts) for the contract tests: started on a temp state folder, found through its
// daemon.json, and a page's socket on it that records every frame. Not a test file itself.
import { closeSync, cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { once } from 'node:events';
import { after } from 'node:test';
import { WebSocket } from 'ws';
import { readDaemonInfo } from '../src/daemon-files.ts';
import type { DaemonInfo } from '../src/daemon-files.ts';

export const MAIN = new URL('../src/main.ts', import.meta.url).pathname;
export const FIXTURES = new URL('./fixtures/claude', import.meta.url).pathname;
export const NODE_FLAGS = ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'];
const BACKEND = new URL('..', import.meta.url).pathname;
const WEB = new URL('../../web', import.meta.url).pathname;

export const tmp = (name = 'daemon') => mkdtempSync(join(tmpdir(), `synopia-${name}-`));

// Every state folder a daemon of this test file runs on. When the file ends (its tests done, or the
// runner's SIGTERM, or Ctrl-C), whatever still names one is SIGKILLed: a check that failed before its
// own stop, or a handover's new daemon, would otherwise keep the file's process, and the whole run, alive
// and outlive it (a daemon without --no-parent lives on by design).
const owned = new Set<string>();
export function own(stateDir: string): string { owned.add(stateDir); return stateDir; }
function killOwned(): void { for (const d of owned) killAll(d); owned.clear(); }
after(killOwned);
process.on('exit', killOwned);
for (const [sig, n] of [['SIGTERM', 15], ['SIGINT', 2], ['SIGHUP', 1]] as const) process.once(sig, () => { killOwned(); process.exit(128 + n); });

// How long a wait on a process start may take before it counts as a hang: a start is waited on as an event (its
// daemon.json, its log line, its exit), and this only guards against one that never comes. On a loaded machine a
// daemon's start took over 20 s (2026-12-03, a load average of 28: other sessions' test runs beside this suite's
// own daemons), so a guard near that failed tests with no bug.
export const START_MS = 120_000;

export async function waitFor<T>(get: () => T | null | undefined | false, ms = 15_000, what = 'a condition'): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 50));
  }
}

// A copy of a fixture tree, so a test can change its files and its script.
export function fixtureCopy(src = FIXTURES): string {
  const dir = join(tmp('claude'), 'claude');
  cpSync(src, dir, { recursive: true });
  return dir;
}

// The flags for the scripted SDK over a claude tree (dev/scripted-sdk.ts): a copy of the fixture tree
// unless given, since the script writes to the transcripts as a CLI would.
export function scripted(claude = fixtureCopy()): string[] {
  return ['--claude-dir', claude, '--sdk-script', join(claude, 'sdk-script.json')];
}

export type Daemon = { child: ChildProcess; info: DaemonInfo; stateDir: string; log: () => string; stop: () => Promise<void> };

// `args` follow `--state-dir`; the daemon is ready once its daemon.json names its pid.
export async function startDaemon(args: string[], opts: { stateDir?: string; main?: string; stdio?: StdioOptions } = {}): Promise<Daemon> {
  const stateDir = own(opts.stateDir ?? tmp('state'));
  const child = spawn(process.execPath, [...NODE_FLAGS, opts.main ?? MAIN, '--state-dir', stateDir, ...args], { stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const info = await Promise.race([
    waitFor(() => { const i = readDaemonInfo(stateDir); return i?.pid === child.pid ? i : null; }, START_MS, 'daemon.json'),
    exited.then(([code]) => { throw new Error(`the daemon exited with ${code} before it was ready`); }),
  ]).catch((e) => {
    child.kill('SIGKILL'); // never ready: a daemon left running keeps the test file's process, and the whole run, alive
    throw e;
  });
  return {
    child, info, stateDir,
    log: () => { try { return readFileSync(join(stateDir, 'backend.log'), 'utf8'); } catch { return ''; } },
    stop: async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await exited; } },
  };
}

export type Msg = { t: string; [k: string]: unknown };
export type Page = {
  ws: WebSocket; hello: Msg; frames: Msg[];
  send: (m: object) => void;
  // the first frame from `since` on (an index into frames) of type `t` that `ok` accepts
  next: (t: string, ok?: (m: Msg) => boolean, ms?: number, since?: number) => Promise<Msg>;
  close: () => Promise<void>;
};

// A page's socket: the token first, then every frame recorded from the hello on.
export async function connectPage(info: Pick<DaemonInfo, 'port' | 'token'>): Promise<Page> {
  const origin = `http://127.0.0.1:${info.port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`, { origin });
  const frames: Msg[] = [];
  ws.on('message', (d) => frames.push(JSON.parse(String(d))));
  await once(ws, 'open');
  ws.send(JSON.stringify({ t: 'auth', token: info.token }));
  const next: Page['next'] = async (t, ok = () => true, ms = 10_000, since = 0) => {
    const found = () => frames.slice(since).find((m) => m.t === t && ok(m));
    return waitFor(found, ms, `a ${t} frame`);
  };
  const hello = await next('hello');
  return {
    ws, hello, frames, next,
    send: (m) => ws.send(JSON.stringify(m)),
    close: async () => { if (ws.readyState === ws.CLOSED) return; const c = once(ws, 'close'); ws.close(); await c; },
  };
}

// A copy of app/backend/{src, dev, package.json, package-lock.json, node_modules} beside a link to app/web
// (or a copy of it, `web: 'copy'`), as main.ts finds them: a test can change its code (an update, a new
// daemon that fails, a crash, a page edit).
export function backendCopy(o: { web?: 'link' | 'copy' } = {}): { main: string; dir: string } {
  const app = join(tmp('backend'), 'app'), dir = join(app, 'backend');
  mkdirSync(dir, { recursive: true });
  for (const d of ['src', 'dev']) cpSync(join(BACKEND, d), join(dir, d), { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) cpSync(join(BACKEND, f), join(dir, f));
  symlinkSync(join(BACKEND, 'node_modules'), join(dir, 'node_modules'));
  if (o.web === 'copy') cpSync(WEB, join(app, 'web'), { recursive: true });
  else symlinkSync(WEB, join(app, 'web'));
  return { main: join(dir, 'src', 'main.ts'), dir };
}

// A daemon as the shell starts it: stdout and stderr are <state>/daemon.log, where a new daemon's go too.
export async function shellDaemon(args: string[], main = MAIN): Promise<Daemon & { daemonLog: () => string }> {
  const stateDir = tmp('state'), file = join(stateDir, 'daemon.log');
  const fd = openSync(file, 'a');
  try {
    const d = await startDaemon(args, { stateDir, main, stdio: ['ignore', fd, fd] });
    return { ...d, daemonLog: () => readFileSync(file, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

// Every distinct daemon.json seen until `until` settles, read every 20 ms: a handover's mark lives
// only until the new daemon listens.
export async function watchDaemonJson(stateDir: string, until: Promise<unknown>): Promise<DaemonInfo[]> {
  const seen: DaemonInfo[] = [];
  let done = false;
  void until.then(() => { done = true; }, () => { done = true; });
  while (!done) {
    const i = readDaemonInfo(stateDir);
    if (i && JSON.stringify(i) !== JSON.stringify(seen.at(-1))) seen.push(i);
    await new Promise((ok) => setTimeout(ok, 20));
  }
  return seen;
}

// GET or POST /api/<path> with the daemon's token.
export const api = (info: Pick<DaemonInfo, 'port' | 'token'>, path: string, init?: RequestInit) =>
  fetch(`http://127.0.0.1:${info.port}/api/${path}${path.includes('?') ? '&' : '?'}token=${info.token}`, init);

// Every process whose command line names `stateDir` (a daemon and each new daemon it started, which
// inherits its flags), SIGKILLed: a test that fails halfway leaves no daemon behind.
export function killAll(stateDir: string): void {
  const ps = spawnSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout ?? '';
  for (const line of ps.split('\n')) {
    if (!line.includes(stateDir)) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (pid > 0 && pid !== process.pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
}
