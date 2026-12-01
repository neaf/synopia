// Bash mode (R5.13, 2026-11-24; a terminal, 2026-11-26), as `!` in the Claude Code CLI: a command typed
// after `!` runs in the session's folder through the user's shell (`$SHELL -c <command>`, the daemon's env,
// which login-env.ts merged at start), never interpolated into another shell string. It runs in one
// pseudo-terminal for its whole run (pty.ts), so it sees a terminal (isatty) and can read a line typed into
// it, with stderr on its own pipe as before. Its shell view is that terminal (2026-11-27): terms.ts keeps the
// raw stream for the page's terminal emulator (stderr in red), and takes your keys and the view's size.
// TERM=xterm-256color, and PAGER=cat, so `git log` and the like print and end instead of waiting in a
// pager. Its output as plain text (pty.ts plainText: no escape sequences, the pty's CRLF as LF), capped at
// 30,000 characters (the Bash tool's default), is what the row, the preview and Claude get. Ctrl-C typed in
// its terminal interrupts it (the pty's SIGINT to its group; an exit of 130 after it reads as stopped by
// you); kill() (its stop) ends its whole tree (pty.ts stop: SIGCONT to what is stopped, SIGTERM leaves
// first, SIGKILL 3 s later). It waits for input by
// pty.ts InputWatch's rule (live run IN-1), which never makes the session need you (R8.2, 2026-12-01: you
// started it and know it's there), and gets its panel card by runs.ts cardAt. The
// command and its output then go to the session in the CLI's format (`<bash-input>`, `<bash-stdout>`,
// `<bash-stderr>`), joined with "\n" into one user message that starts a turn (R5.13, 2026-11-27:
// session.ts shareBang, sdk.ts pushBang), so Claude reacts to it without a follow-up of yours. A command
// you typed into (a key of yours reached its terminal while it ran: `typed`) is yours instead (R5.13,
// 2026-12-01): its end wakes no one, and Claude gets one line in place of it (bashNote), as context that
// goes with your next message (session.ts noteBang).
import { InputWatch, plainText, shellPty } from './pty.ts';
import type { PtyRun, PtyStart } from './pty.ts';
import { cardAt } from './runs.ts';
import type { Term, Terms } from './terms.ts';

export const BANG_CAP = 30_000;
export const KILL_AFTER_MS = 3000;
export const BANG_TICK_MS = 100; // the page gets the output at most this often while it runs

// One run, as the page shows it until its records land in the transcript. `exit`: the shell's exit
// code (128 + the signal's number when a signal ended it); null while it runs. `end`: when it ended (ms).
// `waiting`: it waits for input now (pty.ts InputWatch: a prompt-shaped last line, quiet); `quiet`: no
// output for a while without such a line, so it may wait (a hint only); `waitedAt`: when it first waited.
// `cardAt`: when its panel card shows (runs.ts), null for none. `typed`: a key of yours reached it while it
// ran (terms.ts Term.typedInto), set at its end: it is yours, and its end wakes no one (R5.13, 2026-12-01).
export type BangRun = {
  id: string; cmd: string; out: string; err: string; cut: boolean;
  running: boolean; exit: number | null; interrupted: boolean; at: number; end: number | null;
  waiting: boolean; quiet: boolean; waitedAt: number | null; cardAt: number | null; typed: boolean;
  error?: string; // it couldn't start, or couldn't go to Claude
};

export type BangOptions = {
  id: string;
  cmd: string;
  cwd: string;
  env?: NodeJS.ProcessEnv; // default: the daemon's (with the login env merged)
  shell?: string; // default: $SHELL, else /bin/zsh
  cap?: number;
  killAfterMs?: number;
  tickMs?: number;
  promptMs?: number; // pty.ts PROMPT_QUIET_MS
  hintMs?: number; // pty.ts QUIET_HINT_MS
  now?: () => number;
  start?: PtyStart; // default: pty.ts shellPty
  terms?: Terms; // its terminal for the page (terms.ts); none in some tests
  onUpdate: (run: BangRun) => void; // throttled while it runs
  onDone: (run: BangRun) => void;
};

export class Bang {
  readonly run: BangRun;
  private pty: PtyRun | null = null;
  private term: Term | null = null;
  private opts: BangOptions;
  private tick: NodeJS.Timeout | null = null;
  private watch: InputWatch | null = null;
  private finished = false;
  private raw = { out: '', err: '' }; // what the pty gave, before plainText and the cap
  private full = false; // the cap was reached: nothing more is kept

  constructor(opts: BangOptions) {
    this.opts = opts;
    const at = this.now();
    this.run = { id: opts.id, cmd: opts.cmd, out: '', err: '', cut: false, running: true, exit: null, interrupted: false, at, end: null, waiting: false, quiet: false, waitedAt: null, cardAt: cardAt(at, null), typed: false };
    const env = { ...(opts.env ?? process.env), TERM: 'xterm-256color', PAGER: 'cat', GIT_PAGER: 'cat' };
    const shell = opts.shell || env.SHELL || '/bin/zsh';
    this.term = opts.terms?.open(opts.id, { write: (d) => this.pty?.write(d), resize: (c, r) => this.pty?.resize(c, r) }) ?? null;
    const size = opts.terms?.size;
    try {
      this.pty = (opts.start ?? shellPty)(opts.cmd, { cwd: opts.cwd, env, shell, login: false, cols: size?.cols, rows: size?.rows, onData: (d) => this.take('out', d), onErr: (d) => this.take('err', d) });
    } catch (e) {
      // spawn throws for some arguments (a NUL byte in the command): the caller hears it after this
      // constructor returns, as for any other end, never from inside it
      queueMicrotask(() => this.fail(e));
      return;
    }
    this.watch = new InputWatch({ now: () => this.now(), promptMs: opts.promptMs, hintMs: opts.hintMs, onChange: (st) => {
      if (this.finished) return;
      Object.assign(this.run, st);
      this.run.cardAt = cardAt(this.run.at, null, st.waitedAt);
      this.opts.onUpdate(this.run);
    } });
    void this.pty.done.then((end) => {
      if (end.error) { this.fail(end.error); return; }
      this.run.exit = end.code;
      this.finish();
    });
  }

  // Its stop: its whole tree ends (pty.ts stop, reap.ts: SIGCONT to what is stopped, SIGTERM leaves first,
  // SIGKILL after 3 s to what is still there with the same start).
  kill(): void {
    if (this.finished || !this.pty) return;
    this.run.interrupted = true;
    this.pty.stop(this.opts.killAfterMs ?? KILL_AFTER_MS);
  }

  // The cap the output is cut at, in characters (code points).
  get cap(): number {
    return this.opts.cap ?? BANG_CAP;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  // The output as plain text (pty.ts plainText, the one place the pty's CRLF and escapes go), out and err
  // together cut at the cap by code point (a cut never splits a surrogate pair).
  private take(which: 'out' | 'err', d: string): void {
    if (this.finished) return;
    this.watch?.take(which, d);
    if (which === 'out') this.term?.push(d);
    else this.term?.pushLines(`\x1b[31m${d}\x1b[39m`);
    if (this.full) { this.run.cut = true; return; }
    this.raw[which] += d;
    const out = [...plainText(this.raw.out)], err = [...plainText(this.raw.err)];
    if (out.length + err.length > this.cap || this.raw.out.length + this.raw.err.length > 8 * this.cap) {
      this.full = true;
      this.run.cut = true;
      const keepOut = Math.min(out.length, this.cap);
      this.run.out = out.slice(0, keepOut).join('');
      this.run.err = err.slice(0, Math.max(0, this.cap - keepOut)).join('');
    } else {
      this.run.out = out.join('');
      this.run.err = err.join('');
    }
    if (!this.tick) this.tick = setTimeout(() => { this.tick = null; if (!this.finished) this.opts.onUpdate(this.run); }, this.opts.tickMs ?? BANG_TICK_MS);
  }

  private fail(e: unknown): void {
    if (this.finished) return;
    this.run.error = `The command couldn't start: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    this.finish();
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.tick) clearTimeout(this.tick);
    this.watch?.stop();
    if (this.term?.ctrlC() && this.run.exit === 130) this.run.interrupted = true; // Ctrl-C typed in its terminal ended it
    this.run.typed = this.term?.typedInto ?? false;
    this.term?.end();
    this.run.running = false;
    this.run.waiting = false;
    this.run.quiet = false;
    this.run.end = this.now();
    this.run.cardAt = cardAt(this.run.at, this.run.end, this.run.waitedAt);
    this.opts.onDone(this.run);
  }
}

// ---------- the CLI's format ----------

export const bashInput = (cmd: string): string => `<bash-input>${cmd}</bash-input>`;

// The output record. A cut output, and a non-zero exit (or the interrupt that ended it), end the
// stderr with a line each, so Claude reads them as the page shows them (parseBashOutput takes them off).
// `cap`: the run's cap (Bang.cap).
export function bashOutput(run: Pick<BangRun, 'out' | 'err' | 'cut' | 'exit'> & { interrupted?: boolean }, cap = BANG_CAP): string {
  const tail: string[] = [];
  if (run.cut) tail.push(`[Output cut at ${cap.toLocaleString('en-US')} characters]`);
  if (run.interrupted) tail.push(`Interrupted by the user, exit code ${run.exit ?? '?'}`);
  else if (run.exit !== null && run.exit !== 0) tail.push(`Exit code ${run.exit}`);
  const err = tail.length ? [run.err.replace(/\n$/, ''), ...tail].filter(Boolean).join('\n') : run.err;
  return `<bash-stdout>${run.out}</bash-stdout><bash-stderr>${err}</bash-stderr>`;
}

// How long it ran, as the page's format.js took writes it: "5s", "8m", "4h 0m".
export function took(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// A command you typed into (R5.13, 2026-12-01, the user: "I closed a staging console after we finished our
// QA session. The output went to the agent and he responded to it while it's completely irrelevant"): one
// line for Claude in place of its output, in the record shape of any `!` command, so its row lands in place
// and reads as ended (parseBashOutput's `typed`). Sent as `shouldQuery: false` context (session.ts noteBang).
// One you stopped with Ctrl-C (or its stop) says so, so its row still reads "Stopped by you".
export const typedLine = (cmd: string, ms: number, stopped = false): string =>
  `The user ran \`${cmd}\` interactively for ${took(ms)}; ${stopped ? 'they stopped it' : 'it has ended'}.`;
export function bashNote(run: Pick<BangRun, 'cmd' | 'at' | 'end'> & { interrupted?: boolean }): string {
  return `${bashInput(run.cmd)}\n<bash-stdout>${typedLine(run.cmd, Math.max(0, (run.end ?? run.at) - run.at), run.interrupted)}</bash-stdout><bash-stderr></bash-stderr>`;
}
const TYPED = /^The user ran `[\s\S]*` interactively for (\d+s|\d+m|\d+h \d+m); (it has ended|they stopped it)\.$/;

// One user record's `!` commands, as the CLI writes them (docs/Claude Code transcripts.md, "Bash mode
// records"): the CLI joins the `shouldQuery: false` messages it holds into one record with "\n", so a
// record can hold a command and its output, several commands, and the next prompt after them. `runs`:
// the commands in order, each with its output when the record holds it; `rest`: the text after them
// (a prompt, or ''). Null when the text doesn't start with a command.
export type BashRun = { cmd: string; out: BashOutput | null };
const RUN = /^<bash-input>([\s\S]*?)<\/bash-input>\s*(?:<bash-stdout>([\s\S]*?)<\/bash-stdout>\s*<bash-stderr>([\s\S]*?)<\/bash-stderr>\s*)?/;
export function splitBash(text: string): { runs: BashRun[]; rest: string } | null {
  const runs: BashRun[] = [];
  let rest = text;
  for (let m = RUN.exec(rest); m; m = RUN.exec(rest)) {
    runs.push({ cmd: m[1], out: m[2] === undefined ? null : parseBashOutput(`<bash-stdout>${m[2]}</bash-stdout><bash-stderr>${m[3]}</bash-stderr>`) });
    rest = rest.slice(m[0].length);
  }
  if (!runs.length) return null;
  // An output that holds the tags' own text: then the record is one command and its output, read whole.
  if (/<\/bash-(?:stdout|stderr|input)>/.test(rest)) {
    const one = /^<bash-input>([\s\S]*?)<\/bash-input>\s*(<bash-stdout>[\s\S]*)$/.exec(text);
    const out = one ? parseBashOutput(one[2]) : null;
    if (one && out) return { runs: [{ cmd: one[1], out }], rest: '' };
    const cmd = parseBashInput(text);
    if (cmd !== null) return { runs: [{ cmd, out: null }], rest: '' };
  }
  return { runs, rest };
}

export function parseBashInput(text: string): string | null {
  const m = /^<bash-input>([\s\S]*)<\/bash-input>\s*$/.exec(text);
  return m ? m[1] : null;
}

// `typed`: the record is bashNote's line for a command you typed into, how long it ran ("4h 0m"); its
// output went to no one.
export type BashOutput = { out: string; err: string; cut: boolean; exit: number | null; interrupted?: boolean; typed?: string };

export function parseBashOutput(text: string): BashOutput | null {
  const m = /^<bash-stdout>([\s\S]*)<\/bash-stdout>\s*<bash-stderr>([\s\S]*)<\/bash-stderr>\s*$/.exec(text);
  if (!m) return null;
  const typed = m[2] === '' ? TYPED.exec(m[1]) : null;
  if (typed) return typed[2] === 'it has ended' ? { out: '', err: '', cut: false, exit: null, typed: typed[1] } : { out: '', err: '', cut: false, exit: null, interrupted: true, typed: typed[1] };
  let err = m[2], exit: number | null = null, cut = false, interrupted = false;
  const ex = /(?:^|\n)(Interrupted by the user, exit code|Exit code) (\d+)$/.exec(err);
  if (ex) { exit = Number(ex[2]); interrupted = ex[1] !== 'Exit code'; err = err.slice(0, ex.index); }
  const ct = /(?:^|\n)\[Output cut at [\d,]+ characters\]$/.exec(err);
  if (ct) { cut = true; err = err.slice(0, ct.index); }
  return interrupted ? { out: m[1], err, cut, exit, interrupted } : { out: m[1], err, cut, exit };
}
