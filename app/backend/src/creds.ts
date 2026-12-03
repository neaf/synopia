// Credential refresh (R8.2, FR-STAT-02, 2026-11-26; one for the machine since 2026-12-03), the one owner: the
// machine's refresh command, the run of it, and what the page shows of it. The user, 2026-12-03: "On this
// machine the only way to authenticate Claude is via the bin/awslogin in the […] folder, regardless of the
// project I'm working on." A session whose model sign-in expired (status.ts signed out: an authentication
// failure the CLI retries, or a reply that failed on it) joins the one refresh. With a command saved (state.json
// `refreshCommand`), Synopia runs it once for that expiry, shared by every session that waits on it, whatever
// its folder: `zsh -lc <command>` from the home folder, or, when the command starts with an absolute path to a
// script inside a git repo, from that repo's top level (a script that calls its repo's helpers by relative paths works),
// in one pseudo-terminal for the whole run (pty.ts), so a sign-in that prints a code, opens the browser or
// asks for Enter works. It is a run like any other (2026-11-26): its preview in the dock line, its card (runs.ts
// cardAt) with the lock, and its shell view, a terminal (terms.ts, 2026-11-27, id `creds:<folder it runs in>`)
// that takes your keys, Ctrl-C too; Cancel on the dock line stops it. While it waits for input (pty.ts
// InputWatch) its sessions read "Needs you, sign-in expired" again, not refreshing. Exit 0: the sessions'
// sign-in clears and the CLI's next retry takes the new credentials (it reloads them after a credential
// error); a session whose turn already failed on them resumes it once (session.ts credentialsRefreshed). A
// failure, or no command yet: the sessions need you, and the dock line offers the command to save (prefilled
// with the user's own `awsAuthRefresh` setting, the one the CLI would use, else an executable bin/aws-login in
// the session's repo as an absolute path, else empty). Saving sets the one command and runs it at once; saving
// it empty clears it. The command's output is only sent to the pages, never logged nor stored. Claude Code's
// own `awsAuthRefresh` is left as it is (docs/Agent SDK.md, live run AR-1).
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PtyRun, PtyStart } from './pty.ts';
import { InputWatch, plainText } from './pty.ts';
import { cardAt } from './runs.ts';
import type { Terms } from './terms.ts';
import type { Log } from './log.ts';
import { nullLog } from './log.ts';
import { sentence } from './mcp.ts';

export const RUN_TIMEOUT_MS = 10 * 60_000; // a browser sign-in waits on you
// A sign-in that expires again this soon after a refresh that succeeded doesn't run it again (no loop).
export const AGAIN_MS = 60_000;
const OUT_CAP = 16 * 1024;

// ask: no command saved; running; failed: the last run failed (or the credentials still fail); idle: nothing.
export type Phase = 'idle' | 'ask' | 'running' | 'failed';
// `root`: the folder the command runs in (runFolder); `at`: when the run started (ms, 0 with none); `waiting`,
// `quiet`: pty.ts InputWatch's; `cardAt`: runs.ts.
export type CredsFrame = { t: 'creds'; root: string; sids: string[]; phase: Phase; command: string; output: string; error: string; at: number; waiting: boolean; quiet: boolean; cardAt: number | null };

export type CredsDeps = {
  start: PtyStart;
  command: () => string; // state.json `refreshCommand`, '' with none
  setCommand: (command: string) => void; // the store writes it
  prefill: (cwd: string) => Promise<string>; // guessCommand, for the session that asks
  runDir: (command: string) => Promise<string>; // runFolder
  send: (msg: CredsFrame) => void; // to every page
  refreshing: (sids: string[], on: boolean) => void; // their status (status.ts setRefreshing)
  refreshed: (sids: string[]) => void; // their sign-in works again (status.ts credentialsRefreshed)
  log?: Log;
  shell?: string;
  now?: () => number;
  timeoutMs?: number;
  againMs?: number; // AGAIN_MS (checks: shorter)
  promptMs?: number; // pty.ts PROMPT_QUIET_MS
  hintMs?: number; // pty.ts QUIET_HINT_MS
  terms?: Terms; // its terminal for the page (terms.ts)
};

type Refresh = { root: string; sids: Set<string>; phase: Phase; prefill: string; output: string; error: string; okAt: number; run: PtyRun | null; at: number; watch: InputWatch | null };

// The git top level of `dir` (the nearest folder with a `.git` folder or file), else null.
export async function gitTop(dir: string): Promise<string | null> {
  for (let d = dir; ; d = dirname(d)) {
    try {
      await stat(join(d, '.git'));
      return d;
    } catch { /* not here */ }
    if (dirname(d) === d) return null;
  }
}

// The script a command starts with, when it is an absolute path (quoted or not, `~/` for the home folder).
export function scriptOf(command: string, home: string): string | null {
  const m = /^\s*(?:'([^']*)'|"([^"]*)"|(\S+))/.exec(command);
  const w = m ? m[1] ?? m[2] ?? m[3] : '';
  const p = w.startsWith('~/') ? join(home, w.slice(2)) : w;
  return p.startsWith('/') ? p : null;
}

// Where the command runs (2026-12-03): the git top level of the script it starts with, when that is a file
// inside a repo, else the home folder.
export async function runFolder(command: string, home: string): Promise<string> {
  const script = scriptOf(command, home);
  if (!script) return home;
  try {
    if (!(await stat(script)).isFile()) return home;
  } catch {
    return home;
  }
  return (await gitTop(dirname(script))) ?? home;
}

// The first guess at the command: the user's `awsAuthRefresh` (sdk.ts awsAuthRefreshOf, read from the home
// folder), else the session's repo's bin/aws-login as an absolute path when it is executable there, else ''.
export async function guessCommand(cwd: string, home: string, awsAuthRefresh: (cwd: string) => Promise<string>): Promise<string> {
  const set = await awsAuthRefresh(home);
  if (set) return set;
  const script = join((await gitTop(cwd)) ?? cwd, 'bin/aws-login');
  try {
    await access(script, constants.X_OK);
    return script;
  } catch {
    return '';
  }
}

// What the page shows of a run's output: no escape sequences, no carriage returns, the last 16 KB.
export function screenText(s: string): string {
  const t = plainText(s);
  return t.length > OUT_CAP ? t.slice(-OUT_CAP) : t;
}

export class Creds {
  private d: CredsDeps;
  private log: Log;
  // the one refresh, shared by every session whose sign-in expired
  private g: Refresh = { root: '', sids: new Set(), phase: 'idle', prefill: '', output: '', error: '', okAt: 0, run: null, at: 0, watch: null };

  constructor(d: CredsDeps) {
    this.d = d;
    this.log = d.log ?? nullLog;
  }

  // A session's sign-in expired (`on`), or works again.
  async signedOut(sid: string, cwd: string, on: boolean): Promise<void> {
    if (!on) { this.leave(sid); return; }
    const f = this.g;
    if (f.sids.has(sid) && f.phase !== 'idle') return;
    f.sids.add(sid);
    if (f.phase === 'running') { if (!f.watch?.state.waiting) this.d.refreshing([sid], true); this.publish(); return; }
    const cmd = this.d.command();
    if (!cmd) { await this.ask(cwd); return; }
    if (f.phase === 'failed') { this.publish(); return; } // waits for your Save
    if (f.okAt && this.now() - f.okAt < (this.d.againMs ?? AGAIN_MS)) {
      f.phase = 'failed';
      f.error = 'The refresh command succeeded, but the credentials still fail.';
      this.publish();
      return;
    }
    await this.run(cmd);
  }

  // Save on the dock line: the machine's command, run at once; empty clears it.
  async save(sid: string, command: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const f = this.g;
    if (f.phase === 'running') return { ok: false, error: 'The refresh command is still running.' };
    const cmd = command.trim();
    f.sids.add(sid);
    if (!cmd) {
      this.d.setCommand('');
      this.log('creds.cleared', { sid });
      f.prefill = '';
      f.phase = 'ask';
      f.error = '';
      this.publish();
      return { ok: true };
    }
    this.d.setCommand(cmd);
    this.log('creds.saved', { sid });
    await this.run(cmd);
    return { ok: true };
  }

  cancel(sid: string): { ok: true } | { ok: false; error: string } {
    const f = this.g;
    if (!f.run || !f.sids.has(sid)) return { ok: false, error: 'No refresh command is running.' };
    this.log('creds.cancel', { sid });
    f.run.stop();
    return { ok: true };
  }

  // The session closed.
  forget(sid: string): void {
    this.leave(sid);
  }

  // What a page that connects is sent.
  frames(): CredsFrame[] {
    return this.g.sids.size && this.g.phase !== 'idle' ? [this.frame()] : [];
  }

  stop(): void {
    this.g.run?.stop();
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private async ask(cwd: string): Promise<void> {
    const f = this.g;
    if (f.phase !== 'ask') {
      f.phase = 'ask';
      f.error = '';
      f.prefill = await this.d.prefill(cwd);
      f.root = await this.d.runDir(f.prefill);
    }
    this.publish();
  }

  private leave(sid: string): void {
    const f = this.g;
    if (!f.sids.delete(sid)) return;
    if (f.phase === 'running' && !f.watch?.state.waiting) this.d.refreshing([sid], false);
    if (!f.sids.size && f.phase !== 'running') { f.phase = 'idle'; f.error = ''; f.output = ''; }
    this.publish();
  }

  private async run(command: string): Promise<void> {
    const f = this.g;
    f.phase = 'running';
    f.error = '';
    f.output = '';
    f.root = await this.d.runDir(command);
    let raw = '';
    f.at = this.now();
    this.log('creds.run', { sessions: f.sids.size });
    // waiting for input: needs you again (signed out), until output comes
    const watch = new InputWatch({ now: () => this.now(), promptMs: this.d.promptMs, hintMs: this.d.hintMs, onChange: (st) => {
      if (f.watch !== watch) return;
      this.d.refreshing([...f.sids], !st.waiting);
      this.publish();
    } });
    f.watch = watch;
    let run: PtyRun | null = null;
    const term = this.d.terms?.open(`creds:${f.root}`, { write: (d) => run?.write(d), resize: (c, r) => run?.resize(c, r) }) ?? null;
    const size = this.d.terms?.size;
    run = this.d.start(command, {
      cwd: f.root, shell: this.d.shell, timeoutMs: this.d.timeoutMs ?? RUN_TIMEOUT_MS, cols: size?.cols, rows: size?.rows,
      env: { ...process.env, TERM: 'xterm-256color' },
      onData: (text) => {
        watch.take('out', text); // output again: no longer waiting
        term?.push(text);
        raw = (raw + text).slice(-4 * OUT_CAP);
        f.output = screenText(raw);
        this.publish();
      },
    });
    f.run = run;
    this.d.refreshing([...f.sids], true);
    this.publish();
    void run.done.then(({ code, timedOut, killed }) => {
      const ctrlC = Boolean(term?.ctrlC()) && code === 130;
      term?.end();
      f.run = null;
      watch.stop();
      f.watch = null;
      const sids = [...f.sids];
      this.d.refreshing(sids, false);
      if (code === 0) {
        this.log('creds.done', { ok: true });
        f.okAt = this.now();
        f.phase = 'idle';
        f.output = '';
        this.d.refreshed(sids); // every waiting session's sign-in clears: leave() takes them out
        if (!f.sids.size) f.phase = 'idle';
        this.publish();
        return;
      }
      this.log('creds.done', { ok: false, code: code ?? 'none', timedOut });
      const last = sentence(f.output).replace(/\.$/, '');
      f.error = timedOut ? `The refresh command didn't finish within ${Math.round((this.d.timeoutMs ?? RUN_TIMEOUT_MS) / 60_000)} minutes.`
        : code === null || killed || ctrlC ? 'The refresh command was stopped.'
          : `The refresh command ended with exit code ${code}${last ? `: ${last}` : ''}.`;
      f.phase = f.sids.size ? 'failed' : 'idle';
      f.output = '';
      this.publish();
    });
  }

  private frame(): CredsFrame {
    const f = this.g, shown = f.sids.size ? f.phase : 'idle', st = f.watch?.state;
    const running = shown === 'running';
    return { t: 'creds', root: f.root, sids: [...f.sids], phase: shown, command: this.d.command() || f.prefill, output: running ? f.output : '', error: f.error,
      at: running ? f.at : 0, waiting: running && Boolean(st?.waiting), quiet: running && Boolean(st?.quiet), cardAt: running ? cardAt(f.at, null, st?.waitedAt ?? null) : null };
  }

  private publish(): void {
    this.d.send(this.frame());
  }
}
