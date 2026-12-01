// One open session (FR-SES-09..14, FR-BOX-03, FR-KEY-04/05): a state machine over at most one SDK
// process (sdk.ts SessionProcess).
//   idle        no process; the next message starts one (resumed by id)
//   starting    the last terminal check runs (cli-terminals.ts `confirm`); messages wait in the queue
//   running     the process takes messages
//   ending      the idle end closed its input; messages wait for the next process
//   yielded     a terminal's Claude Code holds it (one writer): read-only, a message waits to take it back
//   takingOver  that terminal's CLI is being ended, then your message goes
// Every message to the process goes through `input`. Messages sent while a card waits are held
// behind it (cards.ts) and go once the last card is answered, or back to the box when the turn ends.
import { randomUUID } from 'node:crypto';
import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { SessionProcess, imageError, imagesIn, pluginErrorsOf, userContent } from './sdk.ts';
import type { Content, Cron, Image, InterruptResult, McpControl, MenuSource, Plugin, PluginError, Returned, Sdk, StartOptions } from './sdk.ts';
import type { Append } from './bundle.ts';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { cardOf } from './agent-tools.ts';
import { SessionStatus, queuesBehind } from './status.ts';
import type { Running, StatusEntry, Timer } from './status.ts';
import type { Terminal } from './cli-terminals.ts';
import { takeoverNote } from './cli-terminals.ts';
import { Cards } from './cards.ts';
import type { CardAnswer } from './cards.ts';
import type { Transcripts } from './transcripts.ts';
import type { Publisher } from './publisher.ts';
import type { ImageRef, Item } from './transcript.ts';
import { imageSize } from './transcript.ts';
import type { Client } from './server.ts';
import type { Store } from './store.ts';
import type { Log } from './log.ts';
import { Bang, bashInput, bashNote, bashOutput } from './bang.ts';
import { movedContext, RESUME_TEXT } from './claude-jsonl.ts';
import type { BangRun } from './bang.ts';
import type { Terms } from './terms.ts';

// The idle end (2026-11-30, the resource plan, option A): a process with no turn ends this long after its last
// one, the session in view (resources.ts `inView`, the one viewed last) at IDLE_MS, one not in view at
// IDLE_AWAY_MS, any under memory pressure at IDLE_PRESSED_MS; a shorter `idleMs` (tests) caps all three.
export const IDLE_MS = 30 * 60 * 1000;
export const IDLE_AWAY_MS = 10 * 60 * 1000;
export const IDLE_PRESSED_MS = 2 * 60 * 1000;
export type IdleClass = 'view' | 'away' | 'pressed';
export function idleTime(idleMs: number, c: IdleClass): number {
  return c === 'pressed' ? Math.min(idleMs, IDLE_PRESSED_MS) : c === 'away' ? Math.min(idleMs, IDLE_AWAY_MS) : idleMs;
}
const STREAM_MS = 50; // at most one stream preview per this many ms and session
const YIELD_INTERRUPT_MS = 3000; // a yield waits this long for the interrupt before it ends the process
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The page that acted, for its toasts and its message box; null: none, or every page.
export type By = Client | null;

// A message you sent while a turn ran, shown pending at the end of the transcript until it lands.
// `landed`: the id of the prompt item it became; the page shows that item instead once it has it.
// `queued`: sent during a turn. `imgs`: its pasted images as the page loads them (`GET /api/image`
// with ref `queued:<id>:<n>`, queuedImage), in the order the message sends them, so they show as a
// posted prompt's do (R5.5, R5.13).
export type QueuedMessage = { id: string; text: string; images: number; imgs?: ImageRef[]; landed?: string; queued?: boolean };
type Outbox = QueuedMessage & { at: number; pics: Image[] };
// A queued message that hasn't landed by this long after the turn stopped running is dropped (it
// landed in a form the match missed, or it is gone).
export const OUTBOX_GRACE_MS = 5000;
// Bash mode (R5.13): the `!` command that runs, or ran, shown at the end of the transcript until
// its records land. `landed`: the id of the bash item it became; the page shows that item instead.
export type ShownBang = BangRun & { landed?: string };
// The `!` runs of this session since the daemon started, newest last, as the background panel lists them
// (R7.1, 2026-11-26): what ran, when and how it ended, without the output (bangOutput has it).
// `waiting`, `quiet`, `cardAt`, `typed`: bang.ts BangRun's (it waits for input, it may, when its card shows,
// you typed into it).
export type BangMeta = { id: string; cmd: string; at: number; end: number | null; running: boolean; exit: number | null; interrupted: boolean; waiting: boolean; quiet: boolean; cardAt: number | null; typed: boolean; landed?: string };
const BANGS_KEPT = 10;

// The process side of a session (the header comment's states). status.ts SessionState is what the page shows.
export type Phase = 'idle' | 'starting' | 'running' | 'ending' | 'yielded' | 'takingOver';
export type SendResult = { ok: true; sid: string } | { ok: false; error: string };

// f, f (R9.8): how "send queued messages now" changes the turn, as the CLI's Ctrl+Enter does
// (docs/Agent SDK.md, "Sending queued messages now", live runs PR-1 and PR-2). `queued`: messages in
// the CLI's queue (pushed during the turn, not yet taken in); `fg`: the main conversation's running
// foreground Bash and Agent steps, `ready` once their task_started came.
//   send        the turn is over: the draft goes as any message
//   now         nothing queued, a draft: it goes as `priority: 'now'` with a human origin
//   background  messages queued, foreground main steps: backgroundTasks(id) for each, then the draft
//   wait        messages queued, a main step not yet registered as a task: wait for it, then again
//   interrupt   messages queued, Claude only writing or running a step that can't move: the plain
//               interrupt (the queue stays and runs next), then the draft
//   none        nothing it can do, and why: a card waits (it comes first), no process of ours, nothing queued
// Never 'now' while anything is queued: it would overtake the queue.
export type NowRoute = { kind: 'send' | 'now' | 'interrupt' } | { kind: 'background' | 'wait'; ids: string[] } | { kind: 'none'; error: string };
export const NOTHING_QUEUED = 'Nothing is queued any more.';
export function nowRoute(o: { driven: boolean; working: boolean; cards: number; queued: number; draft: boolean; fg: { ready: string[]; early: string[] } }): NowRoute {
  if (!o.driven) return { kind: 'none', error: 'Synopia isn\'t running this session\'s turn.' };
  if (o.cards) return { kind: 'none', error: 'Claude is waiting for your answer above. Answer it first.' };
  if (!o.working) return o.draft ? { kind: 'send' } : { kind: 'none', error: NOTHING_QUEUED };
  if (!o.queued) return o.draft ? { kind: 'now' } : { kind: 'none', error: NOTHING_QUEUED };
  if (o.fg.early.length) return { kind: 'wait', ids: o.fg.early };
  if (o.fg.ready.length) return { kind: 'background', ids: o.fg.ready };
  return { kind: 'interrupt' };
}
// How long f, f waits for a just-started step's task_started (2 to 5 s for Bash, live run PR-2), and how often it looks.
export const NOW_WAIT_MS = 8000;
const NOW_POLL_MS = 100;

// A message for the process: your prompt (a turn), a `!` command's end (a turn too, R5.13,
// 2026-11-27: sdk.ts pushBang), or context (`shouldQuery: false`, no turn). `inBox`: the page
// still holds the prompt (a take-over), so a refusal leaves it there.
// `by`: the page that sent it, which gets it back in its box if it can't go.
// `images`: the pasted images the content carries, which go back with the text. `now`: f, f's draft
// with nothing queued, pushed as `priority: 'now'` (R9.8).
type Prompt = { kind: 'prompt'; content: Content; uuid: string; text: string; images: Image[]; inBox?: boolean; by?: By; now?: boolean };
type Context = { kind: 'context'; text: string; uuid: string };
type BangEnd = { kind: 'bang'; text: string; uuid: string };
type Input = Prompt | Context | BangEnd;

// The model and effort you chose (state.json `models`). `default` is the CLI's default model; an
// effort of null or missing is the model's default effort.
export type ModelChoice = { model: string; effort?: string | null };

// The one model resolver, for the header (publisher.ts) and the process (startOptions): your choice
// wins whole; else what the transcript last asked for; else settings.model.
export function resolveModel(choice: ModelChoice | null | undefined, transcript: { model: string | null; effort: string | null }, fallback?: string): { model: string | null; effort: string | null } {
  if (choice) return { model: choice.model, effort: choice.effort || null };
  return { model: transcript.model || fallback || null, effort: transcript.effort || null };
}

// What a session needs from cli-terminals.ts (tests pass a fake).
export type TerminalSource = {
  holder(sid: string): Terminal | null;
  // no Claude Code outside Synopia has it open, by a finished scan; absent or false: not known
  free?(sid: string): boolean;
  recheck(sid: string): Terminal | null; // the files again, right before acting
  confirm?(sid: string): Promise<Terminal | null>; // the start check: every live pid verified afresh
  onChange(fn: () => void): void;
  end(t: Terminal, note: string, sid: string): Promise<boolean>; // the CLI ended and its transcript settled
};

export type SessionDeps = {
  store: Store;
  transcripts: Transcripts; // its transcript: facts and what runs by it
  publisher: Publisher; // what pages see of it
  log: Log;
  sdk: Sdk;
  terminals: TerminalSource | null;
  now: () => number;
  timer?: Timer;
  idleMs: number;
  // Which idle end applies to it now (resources.ts through sessions.ts); 'view' without it.
  idleClass?: (sid: string) => IdleClass;
  // One of its Bash calls started or ended (the SDK's tool_use and tool_result): detached.ts scans soon.
  onBash?: (sid: string) => void;
  tilde: (p: string) => string;
  isDir: (abs: string) => boolean; // its folder is there (paths.ts isDir; the scripted SDK pretends its home's are)
  onTurnEnded?: (sid: string) => void;
  onWaiting?: (sid: string) => void;
  onCommands?: (sid: string, commands: SlashCommand[]) => void;
  // Its sign-in expired, or works again (status.ts signed out): creds.ts refreshes the folder's credentials.
  onSignedOut?: (s: Session, signedOut: boolean) => void;
  // The process reports another id (init of a new session, a reset): sessions.ts moves the record.
  rekey: (s: Session, newId: string, why: 'init' | 'reset' | 'moved') => void;
  // Synopia's tools for agents (agent-tools.ts): a fresh server for each process, given the
  // session's id as it is when a tool is called.
  tools?: (caller: () => string) => Record<string, McpSdkServerConfigWithInstance>;
  terms?: Terms; // the terminals of the `!` runs (terms.ts)
  // The bundled harness (R3.17, bundle.ts) for each process start, resume and fork included: the
  // plugin and the text appended to the prompt, built afresh each time for the session's folder (its
  // decided conflicts, assess.ts). None without a bundle.
  harness?: (cwd: string) => Harness;
  // Its plugin didn't load whole (init.plugin_errors of that plugin): sessions.ts toasts it once per daemon.
  onPluginErrors?: (errors: PluginError[]) => void;
};

export type Harness = { plugin: Plugin; append: Append };

export class Session {
  id: string;
  cwd: string; // absolute; another only when it continues in another folder (continueIn)
  gone = false; // its folder was checked and isn't there (R3.11)
  placeholder: boolean;
  choice: ModelChoice | null = null; // a placeholder's model and effort, stored once it has its id
  readonly status: SessionStatus;
  readonly cards: Cards;
  private d: SessionDeps;
  private state: Phase = 'idle';
  private proc: SessionProcess | null = null;
  private queue: Input[] = []; // sent while it starts or ends: the next process takes them, in order
  private held: Prompt[] = []; // sent while a card waits
  private heldBangs: BangEnd[] = []; // `!` commands that ended while a card waits: they go with the held messages
  private notes: Context[] = []; // the lines for `!` commands you typed into that ended during a turn (noteBang)
  private takeover: Prompt | null = null; // your message that takes it back from a terminal
  private terminal: Terminal | null = null; // the terminal's CLI that holds it (read-only while set)
  private stream = new StreamPreview();
  private streamTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private idleFrom = 0; // when the idle end was armed (its last turn's end), so a new idle time counts from there
  private bashIds = new Set<string>(); // its Bash calls' tool use ids, until their result
  private interrupting = false; // an interrupt is on its way: held messages go back to the box
  private contextOnly = false; // the process took only bash mode's context: its init starts no turn
  private bang: Bang | null = null; // the `!` command that runs or ran last: one at a time
  private wasSignedOut = false; // what onSignedOut last said
  private resumed = false; // the latest turn is Synopia's resume after a credential refresh (credentialsRefreshed)
  private ownEnd = 0; // when a process of ours last ended (0: none yet), for feedRunning
  private askId = ''; // the tool use id of the question or plan another process asks (R6.8)
  private closed = false;
  private outbox: Outbox[] = []; // the messages the page shows queued (R5.5), until they land
  private outboxTimer: NodeJS.Timeout | null = null;
  private shownBang: ShownBang | null = null; // the `!` run the page shows, until its records land
  private bangs: ShownBang[] = []; // the runs the panel lists (the last BANGS_KEPT), the shown one last while it is there
  private bangBy: By = null; // the page that ran it
  private forkNext = false; // the next process forks it into `cwd` (continueIn)
  private crons: Cron[] = []; // the process's scheduled tasks (setCrons)

  constructor(id: string, cwd: string, placeholder: boolean, init: StatusEntry | null, d: SessionDeps) {
    this.id = id;
    this.cwd = cwd;
    this.placeholder = placeholder;
    this.d = d;
    this.status = new SessionStatus(init, (e) => this.statusChanged(e), d.now, { timer: d.timer });
    this.cards = new Cards({
      store: d.store,
      sid: () => this.id,
      show: (r) => { d.publisher.setPending(this.id, r); d.onWaiting?.(this.id); },
      clear: (rid) => { d.publisher.clearPending(this.id, rid); d.onWaiting?.(this.id); },
      count: (n) => this.status.setPending(n),
      drained: () => this.releaseHeld(),
      context: () => ({ cwd: d.tilde(this.cwd), modeBefore: d.transcripts.facts(this.id)?.modeBeforePlan || 'auto' }),
      own: (name, input) => cardOf(name, input, d.tilde(this.cwd)), // Synopia's own tools word their card
      tilde: d.tilde,
      now: d.now,
    });
  }

  get phase(): Phase {
    return this.state;
  }

  // Shown: its transcript tails, and its status, terminal, choice and process end are set.
  open(): void {
    const { transcripts, publisher, store } = this.d;
    transcripts.open(this.id, { cwd: this.cwd });
    publisher.attach(this.id, { outbox: () => this.shownOutbox(), bang: () => this.shownBang, bangs: () => this.bangList(), bangOutput: (id) => this.bangOutput(id), landed: (items) => this.landedItems(items), crons: () => this.crons });
    this.terminal = this.placeholder ? null : this.d.terminals?.holder(this.id) ?? null;
    if (this.terminal) {
      this.state = 'yielded';
      this.status.setTerminal(this.terminal.pid); // read-only from the start (R3.2)
    }
    publisher.setStatus(this.id, this.status.status, this.status.at, this.status.detail);
    publisher.setChoice(this.id, this.choiceOf() ?? null);
    this.feedRunning(); // working while its subagents or forks, or a turn of another process, run
    this.askId = transcripts.running(this.id).ask?.toolUseId ?? ''; // an ask already there at open is no change
    const ended = store.state.ended[this.id];
    if (ended) transcripts.processEnded(this.id, ended, store.state.endedFailed[this.id] === true);
  }

  get working(): boolean {
    return Boolean(this.proc) && this.status.working;
  }

  get hasProcess(): boolean {
    return Boolean(this.proc);
  }

  // A terminal holds it, or a message of yours waits to take it back: a send stays in the box.
  get terminalHolds(): boolean {
    return Boolean(this.terminal || this.takeover);
  }

  choiceOf(): ModelChoice | undefined {
    return this.d.store.state.models[this.id] ?? this.choice ?? undefined;
  }

  menuSource(): MenuSource | null {
    return this.proc?.menuSource() ?? null;
  }

  // The MCP control calls of its running process (mcp.ts), else null.
  mcpControl(): McpControl | null {
    return this.proc?.mcpControl() ?? null;
  }

  // ---------- sending ----------

  // The folder's credential refresh command succeeded (creds.ts, R8.2, 2026-11-26). A turn still retrying
  // takes the new credentials at its next retry. A latest main turn that already failed on them is resumed
  // once, with Synopia's fixed message (claude-jsonl.ts RESUME_TEXT) through the normal send path, never
  // your prompt again: only with no message of yours since and nothing queued, held or waiting on a card,
  // and not when that turn was itself the resume (no loop: it stays needs you, sign-in expired).
  credentialsRefreshed(): void {
    const failed = this.status.credentialsRefreshed();
    if (!failed || this.resumed || this.closed || this.gone || this.terminalHolds) return;
    if (this.cards.size || this.held.length || this.queue.length || this.status.queuedCount || this.outbox.some((o) => !o.landed)) return;
    const r = this.send(RESUME_TEXT);
    this.resumed = r.ok;
    this.d.log('session.resume', { sid: this.id, ok: r.ok });
  }

  // `uuid`: the page's id for the message; the page shows it at once (queued while a turn runs).
  // `by`: the page that sent it.
  send(text: string, images: Image[] = [], uuid?: string, by: By = null, now = false): SendResult {
    const bad = imageError(images);
    if (bad) return { ok: false, error: bad };
    const content: Content = userContent(text, images); // the text, then the images whose tags it holds
    if (typeof content === 'string' && !text.trim()) return { ok: false, error: 'Nothing to send.' };
    const m: Prompt = { kind: 'prompt', content, uuid: uuid && UUID.test(uuid) ? uuid : randomUUID(), text, images: imagesIn(content, images), by, ...(now ? { now } : {}) };
    if (this.terminal) return this.queueTakeover(m);
    const queues = queuesBehind(this.status.status); // a turn runs: it shows queued until it lands (R5.5)
    this.resumed = false; // a message of yours: a later credential failure may resume again
    const r = this.deliver(m);
    if (r.ok && uuid && !this.terminalHolds && !this.held.includes(m)) this.sent(uuid, text, images.length, sentImages(content), queues);
    return r;
  }

  // The message goes to Claude: into the running process, behind a card, or a new process.
  private deliver(m: Prompt): SendResult {
    if (this.state === 'idle') {
      const why = this.start();
      if (why === 'terminal' && m.inBox) return this.queueTakeover(m); // another CLI at the last check: wait for it
      if (why === 'terminal') return this.refusedText([m]);
      if (why) return { ok: false, error: why };
    }
    if (this.cards.size) { // queued behind the card, pushed once it is answered
      this.held.push(m);
      this.d.publisher.setHeld(this.id, this.held.map((h) => h.text));
      this.d.log('sessions.held', { sid: this.id });
      return { ok: true, sid: this.id };
    }
    this.input([m]);
    return { ok: true, sid: this.id };
  }

  // The one way into the process. Starting or ending: kept for the next process, in order.
  private input(list: Input[]): void {
    if (!list.length) return;
    const prompt = list.some((m) => m.kind !== 'context'); // a turn: yours, or a `!` command's end
    if (prompt && this.notes.length) list = [...this.notes.splice(0), ...list]; // they go with the next message
    if (this.state === 'starting' || this.state === 'ending') {
      this.queue.push(...list);
      if (prompt && this.state === 'ending') { this.clearIdle(); this.status.turnStarted(); } // shown working meanwhile
      this.d.log('sessions.queued', { sid: this.id, state: this.state, n: list.length });
      return;
    }
    const proc = this.proc;
    if (!proc) return;
    for (const m of list) {
      if (m.kind === 'prompt') proc.push(m.content, m.uuid, m.images, m.now);
      else if (m.kind === 'bang') proc.pushBang(m.text, m.uuid);
      else proc.pushQuiet(m.text, m.uuid);
    }
    if (prompt) {
      this.contextOnly = false;
      this.clearIdle();
      this.status.turnStarted();
    }
    this.d.log('sessions.send', { sid: this.id, n: list.length, prompt });
  }

  // No card waits any more, or the turn ended: the messages held behind the cards go to Claude.
  private releaseHeld(): void {
    if (this.cards.size || this.interrupting || !this.proc || this.proc.done || this.state !== 'running' || !(this.held.length || this.heldBangs.length)) return;
    const held: Input[] = [...this.heldBangs.splice(0), ...this.held.splice(0)];
    this.d.publisher.setHeld(this.id, []);
    this.input(held);
    this.d.log('sessions.released', { sid: this.id, n: held.length });
  }

  // The turn ended with requests or held messages left (an interrupt, the process ending): the
  // requests end and the held messages go back to the message box. A held `!` command's end goes to
  // Claude as context with no turn, as one the interrupt cancelled (quietBangs).
  private endCards(): void {
    this.cards.abortAll();
    const held = this.held.splice(0);
    if (held.length) this.d.publisher.setHeld(this.id, []);
    this.giveBack(held);
    this.quietBangs(this.heldBangs.splice(0));
  }

  // `!` command ends that won't run as a turn (an interrupt cancelled them, or the turn ended on the card
  // they waited behind): Claude still gets them, with no turn, and sees them with your next message.
  private quietBangs(list: { text: string; uuid: string }[]): void {
    if (!list.length) return;
    this.input(list.map((b) => ({ kind: 'context', text: b.text, uuid: randomUUID() })));
    this.d.log('bang.quiet', { sid: this.id, n: list.length });
  }

  // Prompts that didn't go, back to the box of the page that sent each (and out of the outbox).
  private giveBack(prompts: Prompt[]): void {
    const by = new Map<By, Returned[]>();
    for (const m of prompts) {
      if (!m.text.trim() && !m.images.length) continue;
      const list = by.get(m.by ?? null) ?? [];
      list.push({ text: m.text, images: m.images });
      by.set(m.by ?? null, list);
    }
    for (const [to, back] of by) this.restore(back, to);
  }

  // Messages back to the box, with their images (an image-only one too).
  private restore(back: Returned[], to: By): void {
    if (!back.length) return;
    let gone = false;
    for (const { text } of back) {
      const i = this.outbox.findIndex((o) => !o.landed && o.text === text);
      if (i >= 0) { this.outbox.splice(i, 1); gone = true; }
    }
    if (gone) this.d.publisher.changed(this.id);
    this.d.publisher.restore(this.id, back, to);
  }

  private toast(text: string, to: By = null): void {
    this.d.publisher.toast(text, to);
  }

  // Prompts that can't go because a terminal holds the session: back to the box (a take-over's
  // stays there, waiting), with the reason.
  private refusedText(list: Input[]): SendResult {
    const back: Prompt[] = [];
    for (const m of list) {
      if (m.kind !== 'prompt') continue;
      if (m.inBox) this.queueTakeover(m);
      else back.push(m);
    }
    this.giveBack(back);
    return { ok: false, error: `A terminal holds this session (pid ${this.terminal?.pid ?? '?'}). Send again to bring it back.` };
  }

  // ---------- bash mode (R5.13): `!` runs a shell command in the session's folder ----------
  // The output streams to the page (setBang) and, once the command ends, the command and its
  // output go to the session as a turn, queued behind a running one (shareBang); one you typed into goes as one
  // line of context instead (noteBang, 2026-12-01). Not in a session a terminal
  // holds (one writer), and one command at a time.
  runBang(cmd: string, uuid?: string, by: By = null): SendResult {
    if (!cmd.trim()) return { ok: false, error: 'Type a shell command after the !.' };
    if (this.terminalHolds) return { ok: false, error: `A terminal holds this session (pid ${this.terminal?.pid ?? '?'}). Run the command there.` };
    // one writer: a turn another process runs would get the command's context in the middle of it
    if (!this.proc && this.status.externalTurn) return { ok: false, error: 'Another Claude Code process is running this session\'s turn. Run the command once it ends.' };
    if (this.bang?.run.running) return { ok: false, error: 'A shell command is still running in this session. Wait for it, or press Ctrl-C in its shell view.' };
    if (this.checkFolder() || !this.cwd) return { ok: false, error: `Folder ${this.d.tilde(this.cwd)} no longer exists` };
    const id = uuid && UUID.test(uuid) ? uuid : randomUUID();
    const bang = new Bang({
      id, cmd, cwd: this.cwd, now: this.d.now, terms: this.d.terms,
      onUpdate: (run) => { if (this.bang === bang) this.setBang(run); },
      onDone: (run) => {
        if (this.bang !== bang) return; // closed meanwhile
        this.d.log('bang.done', { sid: this.id, exit: run.exit, interrupted: run.interrupted, cut: run.cut, chars: run.out.length + run.err.length, failed: Boolean(run.error) });
        if (run.error) this.toast(run.error, this.bangBy); // it couldn't start
        else if (run.typed) this.noteBang(run);
        else this.shareBang(run, bang.cap);
        this.setBang(run);
      },
    });
    this.bang = bang;
    this.bangBy = by;
    this.bangs = [...this.bangs, bang.run].slice(-BANGS_KEPT);
    this.d.log('bang.start', { sid: this.id });
    this.setBang(bang.run);
    return { ok: true, sid: this.id };
  }

  // Stop your running `!` command (R5.13): SIGTERM to its group, SIGKILL 3 s later. What you type goes to its
  // terminal instead (terms.ts), Ctrl-C too.
  stopBang(id: string): SendResult {
    if (!this.bang?.run.running || this.bang.run.id !== id) return { ok: false, error: 'That shell command isn\'t running.' };
    this.d.log('bang.stop', { sid: this.id });
    this.bang.kill();
    return { ok: true, sid: this.id };
  }

  // The panel's list of `!` runs, and one run's output for its shell view (publisher.ts viewOutput).
  private bangList(): BangMeta[] {
    return this.bangs.map((r) => {
      const landed = this.shownBang?.id === r.id ? this.shownBang.landed : (r as ShownBang).landed;
      return { id: r.id, cmd: r.cmd, at: r.at, end: r.end, running: r.running, exit: r.exit, interrupted: r.interrupted, waiting: r.waiting, quiet: r.quiet, cardAt: r.cardAt, typed: r.typed, ...(landed ? { landed } : {}) };
    });
  }

  private bangOutput(id: string): { cmd: string; out: string; err: string; running: boolean } | null {
    const r = this.bangs.find((b) => b.id === id);
    return r ? { cmd: r.cmd, out: r.out, err: r.err, running: r.running } : null;
  }

  // The command and its output go to Claude in the CLI's format, as one message that starts a turn
  // (R5.13, 2026-11-27): Claude reacts to it without your follow-up. During a turn it is queued as your
  // message is ("1 message queued"); behind a waiting card it goes with the held messages. Into the
  // running process, after the ending one, or a process started for it. The page shows its run row
  // only: the message has no band of its own (no outbox entry).
  private shareBang(run: BangRun, cap: number): void {
    if (this.terminalHolds) { run.error = 'Not shared with Claude: a terminal took the session meanwhile.'; return; }
    const fresh = this.state === 'idle';
    if (fresh) {
      const why = this.start();
      if (why) { run.error = `Not shared with Claude: ${why === 'terminal' ? 'a terminal holds this session' : why}.`; return; }
    }
    const m: BangEnd = { kind: 'bang', text: `${bashInput(run.cmd)}\n${bashOutput(run, cap)}`, uuid: run.id };
    if (this.cards.size) this.heldBangs.push(m);
    else this.input([m]);
    this.d.log('bang.shared', { sid: this.id, newProcess: fresh, held: this.cards.size > 0 });
  }

  // A command you typed into is yours (R5.13, 2026-12-01, the user: "Build the more predictable version of the
  // shell handling."): its end wakes no one. Claude gets one line in place of its command and output (bang.ts
  // bashNote) as `shouldQuery: false` context, which the CLI writes at once and joins to your next message
  // (docs/Agent SDK.md, "A `!` command you typed into"). With no turn running it goes now, into a process
  // started for it if none runs; during a turn or behind a card it waits for the turn's end (onMessage
  // `result`) or your next message (input), never into the running turn.
  private noteBang(run: BangRun): void {
    if (this.terminalHolds) { run.error = 'Not shared with Claude: a terminal took the session meanwhile.'; return; }
    const m: Context = { kind: 'context', text: bashNote(run), uuid: run.id };
    if (this.cards.size || queuesBehind(this.status.status)) {
      this.notes.push(m);
      this.d.log('bang.noted', { sid: this.id, later: true });
      return;
    }
    if (this.state === 'idle') {
      const why = this.start();
      if (why) { run.error = `Not shared with Claude: ${why === 'terminal' ? 'a terminal holds this session' : why}.`; return; }
    }
    this.input([m]);
    this.d.log('bang.noted', { sid: this.id, later: false });
  }

  // The turn ended: the lines noteBang kept go in as context, before any held message.
  private flushNotes(): void {
    if (!this.notes.length || this.cards.size || !this.proc || this.proc.done) return;
    this.input(this.notes.splice(0));
  }

  // ---------- its folder (R3.11) ----------

  // One stat of its folder (the session was chosen: opened, shown or sent to; R3.13). True when it is gone;
  // the page then shows the gone line instead of the message field.
  checkFolder(): boolean {
    this.setGone(Boolean(this.cwd) && !this.d.isDir(this.cwd)); // no folder known (a record without one): not gone
    return this.gone;
  }

  private setGone(gone: boolean): void {
    if (this.gone === gone) return;
    this.gone = gone;
    this.d.publisher.setGone(this.id, gone);
  }

  // Its folder is gone: it goes on in `abs` as a fork (docs/Agent SDK.md, "Resume and fork in another
  // folder"). The process starts now, resuming it with forkSession in the new folder, and takes one context
  // line that starts no turn (the transcript shows "Continued in …"). Its system/init brings the fork's id,
  // which takes this session's place (sessions.ts rekey); the old id stays a past session.
  continueIn(abs: string): SendResult {
    if (this.placeholder) return { ok: false, error: 'This session has nothing to continue yet.' };
    if (this.terminalHolds) return { ok: false, error: `A terminal holds this session (pid ${this.terminal?.pid ?? '?'}).` };
    if (this.state !== 'idle') return { ok: false, error: 'This session is still running. Try again once it stops.' };
    const from = this.cwd;
    this.cwd = abs;
    this.forkNext = true;
    this.d.transcripts.moveCwd(this.id, abs);
    this.setGone(false);
    const why = this.start();
    if (why) { // as it was
      this.cwd = from;
      this.forkNext = false;
      this.d.transcripts.moveCwd(this.id, from);
      this.checkFolder();
      return { ok: false, error: why === 'terminal' ? 'A terminal holds this session.' : why };
    }
    this.input([{ kind: 'context', text: movedContext(this.d.tilde(abs), abs, this.d.tilde(from)), uuid: randomUUID() }]);
    this.d.log('session.continue', { sid: this.id });
    return { ok: true, sid: this.id };
  }

  // ---------- the process ----------

  // Test-only (the scripted SDK, app/backend/dev/scripted-sdk.ts): the process starts now with no
  // message, as a resumed session waiting for input, and the script plays its messages. Its init
  // starts no turn. No folder check: no CLI runs. False when a process runs or a terminal holds it.
  startIdle(): boolean {
    if (this.state !== 'idle') return false;
    return this.start(true) === '';
  }

  // Starts the process, or says why not: '' (starting), 'terminal' (a live terminal holds it at the
  // last check; one writer), else the error for the toast. `anyFolder`: startIdle's.
  private start(anyFolder = false): string {
    if (!anyFolder && (this.checkFolder() || !this.cwd)) {
      this.status.failed();
      this.d.log('session.noFolder', { sid: this.id });
      return `Folder ${this.d.tilde(this.cwd)} no longer exists`;
    }
    const terminals = this.placeholder ? null : this.d.terminals;
    const held = terminals?.recheck(this.id) ?? null;
    if (held) {
      this.yieldTo(held);
      this.d.log('session.refused', { sid: this.id, pid: held.pid });
      return 'terminal';
    }
    this.state = 'starting';
    const confirm = terminals?.confirm?.(this.id);
    if (!confirm) this.launch();
    else void confirm.then((t) => this.confirmed(t));
    return '';
  }

  // The start check's answer. A terminal took the session at the last moment: what waited goes back.
  private confirmed(t: Terminal | null): void {
    if (this.closed || this.state !== 'starting') return; // closed, or yielded meanwhile
    if (!t) { this.launch(); return; }
    this.d.log('session.refused', { sid: this.id, pid: t.pid, late: true });
    const waiting = this.queue.splice(0);
    this.state = 'idle';
    this.yieldTo(t);
    const r = this.refusedText(waiting);
    const sent = waiting.find((m): m is Prompt => m.kind === 'prompt' && !m.inBox);
    if (!r.ok && sent) this.toast(r.error, sent.by);
  }

  private launch(): void {
    const harness = this.d.harness?.(this.cwd) ?? null;
    const start = this.startOptions(harness);
    const proc: SessionProcess = new SessionProcess(start, {
      onMessage: (m) => {
        if (this.proc !== proc) return;
        this.status.observe(m); // signed out, no updates, rate limited, compacting, queued (status.ts)
        if (harness && m.type === 'system' && m.subtype === 'init') this.pluginLoaded(m, harness.plugin);
        this.onMessage(m as Msg);
      },
      onPush: (uuid) => this.status.pushed(uuid),
      onCrons: (crons) => { if (this.proc === proc) this.setCrons(crons); },
      // a message the session couldn't take: logged, and the process reads on
      onError: (where, e, m) => this.d.log('session.messageFailed', { sid: this.id, where, type: (m as Msg | undefined)?.type ?? null, error: String((e as Error)?.name ?? 'error') }),
      onExit: (error, ended) => this.onExit(proc, error, ended),
      canUseTool: (name, input, o) => {
        this.d.log('session.ask', { sid: this.id, tool: name, agent: Boolean(o.agentID) });
        return this.cards.park(name, input, o);
      },
    }, this.d.sdk.query);
    this.proc = proc;
    this.forkNext = false; // asked once: the fork's own id comes with its system/init
    this.state = 'running';
    this.contextOnly = true; // until a prompt goes in
    this.feedRunning(); // our process drives it now: the transcript's open turn is ours
    this.d.log('session.start', { sid: this.id, resume: Boolean(start.resume), model: start.model ?? null, plan: Boolean(start.plan) });
    // the parts of the append, never its text (FR-HAR-04)
    if (harness) this.d.log('harness.append', { sid: this.id, names: true, rules: harness.append.rules ? 'used' : 'skipped', decisions: harness.append.decisions });
    this.armIdle(); // a prompt clears it; context alone starts no turn that would
    this.input(this.queue.splice(0));
  }

  // init.plugin_errors of the bundled plugin: logged with counts, and sessions.ts toasts the first.
  private pluginLoaded(init: object, plugin: Plugin): void {
    const errors = pluginErrorsOf(init, plugin);
    if (!errors.length) return;
    this.d.log('harness.pluginErrors', { sid: this.id, n: errors.length });
    this.d.onPluginErrors?.(errors);
  }

  private startOptions(harness: Harness | null): StartOptions {
    const st = this.d.store.state;
    const facts = this.d.transcripts.facts(this.id);
    const m = resolveModel(this.choiceOf(), { model: facts?.model ?? null, effort: facts?.effort ?? null }, st.settings.model);
    const fork = this.forkNext && !this.placeholder;
    // a new session's or a fork's id, chosen here so its processes carry the id it will have (detached.ts)
    const fresh = this.placeholder || fork ? randomUUID() : undefined;
    return {
      cwd: this.cwd,
      resume: this.placeholder ? undefined : this.id,
      fork,
      sessionId: fresh,
      mark: fresh ?? this.id,
      model: m.model && m.model !== 'default' ? m.model : undefined,
      effort: m.effort || undefined,
      plan: facts?.permissionMode === 'plan',
      allowedTools: this.cards.rules(),
      mcpServers: this.d.tools?.(() => this.id),
      ...(harness ? { plugin: harness.plugin, append: harness.append.text } : {}),
    };
  }

  private onExit(proc: SessionProcess, error: Error | null, ended: boolean): void {
    if (this.proc !== proc) return; // closed, yielded or quit: no failure
    this.proc = null;
    this.state = 'idle';
    this.ownEnd = this.d.now();
    this.clearIdle();
    this.clearStream();
    this.setCrons([]); // they fire only while a process runs (a resume brings CronCreate's back; its next Stop lists them)
    const failed = !ended;
    this.d.log('session.exit', { sid: this.id, ended, error: Boolean(error) });
    this.ended(failed);
    this.endCards();
    this.status.processEnded(failed);
    if (failed) {
      const tail = proc.stderrTail();
      const why = tail.length ? tail[tail.length - 1] : error?.message || 'it exited';
      this.toast(`Claude stopped unexpectedly: ${why.slice(0, 300)}`);
    }
    // Messages sent while it was ending start the next process (resumed), in order.
    const next = this.queue.splice(0);
    if (!next.length || this.closed) return;
    const why = this.start();
    if (why) {
      this.giveBack(next.filter((m): m is Prompt => m.kind === 'prompt'));
      return;
    }
    this.input(next);
  }

  // A Bash call's start (an assistant message's tool_use named Bash) or its end (a user message's tool_result for
  // it), its subagents' too (sdk.d.ts SDKAssistantMessage, SDKUserMessage): what it left running is found soon.
  private noteBash(m: Msg): void {
    if (!this.d.onBash || (m.type !== 'assistant' && m.type !== 'user')) return;
    const content = (m.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    let seen = false;
    for (const b of content as { type?: unknown; name?: unknown; id?: unknown; tool_use_id?: unknown }[]) {
      if (b?.type === 'tool_use' && b.name === 'Bash' && typeof b.id === 'string') { this.bashIds.add(b.id); seen = true; }
      if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string' && this.bashIds.delete(b.tool_use_id)) seen = true;
    }
    if (seen) this.d.onBash(this.id);
  }

  private onMessage(m: Msg): void {
    const { transcripts, publisher, log } = this.d;
    this.noteBash(m);
    if (m.type === 'system' && m.subtype === 'init') {
      if (typeof m.session_id === 'string' && m.session_id && m.session_id !== this.id) this.d.rekey(this, m.session_id, this.placeholder ? 'init' : 'moved');
      // a process started only for bash mode's context runs no turn, unless a scheduled task fired (its turn has no
      // message of ours: docs/Agent SDK.md, "Scheduled tasks")
      if (!this.contextOnly || this.crons.length) this.status.turnStarted();
    } else if (m.type === 'system' && m.subtype === 'session_state_changed') {
      this.status.stateChanged(String(m.state));
    } else if (m.type === 'system' && m.subtype === 'status' && typeof m.permissionMode === 'string') {
      log('session.mode', { sid: this.id, mode: m.permissionMode }); // after a plan approval (back to auto), or a model switch
    } else if (m.type === 'system' && m.subtype === 'task_notification' && typeof m.tool_use_id === 'string') {
      // A task ended. The CLI writes its notification to the JSONL only when a turn runs, so
      // between turns this is the only sign that it ended (docs/Agent SDK.md, "Task notifications").
      log('session.task', { sid: this.id, status: String(m.status) });
      transcripts.taskEnded(this.id, m.tool_use_id, String(m.status), typeof m.summary === 'string' ? m.summary : '', typeof m.task_id === 'string' ? m.task_id : '');
    } else if (m.type === 'system' && m.subtype === 'task_started' && typeof m.tool_use_id === 'string' && typeof m.task_id === 'string') {
      // A subagent's shell or monitor: its file has no task id when the SDK drives the CLI (docs/Agent SDK.md).
      transcripts.taskStarted(this.id, m.tool_use_id, m.task_id);
    } else if (m.type === 'system' && m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) {
      // The whole live set (b, b moves steps into it): running or ended at once. Ambient tasks aren't work.
      const ids = (m.tasks as { task_id?: unknown; ambient?: unknown }[]).filter((t) => t && typeof t.task_id === 'string' && t.ambient !== true).map((t) => t.task_id as string);
      log('session.bgTasks', { sid: this.id, n: ids.length });
      transcripts.backgroundTasks(this.id, ids);
    } else if (m.type === 'tool_progress' && typeof m.tool_use_id === 'string' && typeof m.elapsed_time_seconds === 'number') {
      // A running tool's elapsed time, no output (sdk.d.ts SDKToolProgressMessage): its expanded step's timer (R5.6).
      publisher.toolProgress(this.id, m.tool_use_id, m.elapsed_time_seconds);
    } else if (m.type === 'system' && m.subtype === 'commands_changed' && Array.isArray(m.commands)) {
      this.d.onCommands?.(this.id, m.commands as SlashCommand[]);
    } else if (m.type === 'conversation_reset' && typeof m.new_conversation_id === 'string') {
      this.clearStream();
      this.d.rekey(this, m.new_conversation_id, 'reset');
    } else if (m.type === 'stream_event') {
      if (this.stream.event(m as { event: unknown; parent_tool_use_id: string | null })) this.pushStream(false);
    } else if (m.type === 'result') {
      this.clearStream();
      // the main turn's end: the SDK-driven CLI writes none to the transcript without a Stop hook
      // (docs/Claude Code transcripts.md#turn-ends), so the "Worked for" time comes from here
      transcripts.sdkResult(this.id, this.d.now());
      this.status.result({ subtype: String(m.subtype), is_error: m.is_error === true, terminal_reason: typeof m.terminal_reason === 'string' ? m.terminal_reason : undefined, text: typeof m.result === 'string' ? m.result : undefined, queued: typeof m.queued_turn_count === 'number' ? m.queued_turn_count : undefined });
      if (!this.status.signedOutNow) this.resumed = false; // the turn didn't fail on the credentials
      this.d.onTurnEnded?.(this.id);
      this.flushNotes(); // the lines for commands you typed into that ended during it
      this.releaseHeld(); // held behind a card that is gone: they are the next turn
    }
  }

  // The process ended (close, idle end, quit, failure, yield): what ran inside it stopped. Stored,
  // so the transcript reads the same after a restart or a reopen. `failed`: a tool it left without a
  // result reads as failed, not stopped.
  private ended(failed = false): void {
    const at = this.d.now();
    if (!this.placeholder) {
      const st = this.d.store.state;
      st.ended[this.id] = at;
      if (failed) st.endedFailed[this.id] = true;
      else delete st.endedFailed[this.id];
      this.d.store.changed();
    }
    this.d.transcripts.processEnded(this.id, at, failed);
  }

  private statusChanged(e: StatusEntry): void {
    const { publisher, store } = this.d;
    publisher.setStatus(this.id, e.status, e.at, e.detail);
    const out = this.status.signedOutNow;
    if (out !== this.wasSignedOut) {
      this.wasSignedOut = out;
      this.d.onSignedOut?.(this, out);
    }
    // the turn stopped with messages still queued: they go once they've had time to land
    if (!queuesBehind(e.status) && this.outbox.some((o) => !o.landed)) this.laterOutbox(OUTBOX_GRACE_MS);
    const kept = store.state.status[this.id];
    if (!this.placeholder && (kept?.status !== e.status || kept?.at !== e.at)) {
      store.state.status[this.id] = { status: e.status, at: e.at };
      store.changed();
    }
    if (this.status.working || e.status === 'waiting') this.clearIdle();
    else this.armIdle();
  }

  // The process's scheduled tasks (the Stop hook's list, sdk.ts cronsOf), the one owner: shown as still lines
  // in the panel and the sidebar (R7.1), and while any is scheduled the idle end waits, as a task fires only
  // while its process runs (2026-11-30, docs/Agent SDK.md "Scheduled tasks").
  private setCrons(crons: Cron[]): void {
    const same = crons.length === this.crons.length && crons.every((c, i) => JSON.stringify(c) === JSON.stringify(this.crons[i]));
    if (same) return;
    this.crons = crons;
    this.d.log('session.crons', { sid: this.id, n: crons.length });
    this.d.publisher.changed(this.id);
    if (!this.idleTimer && !crons.length && this.proc && !this.status.working && this.status.status !== 'waiting') this.armIdle();
    else if (crons.length) this.clearIdle();
  }

  get scheduled(): Cron[] {
    return this.crons;
  }

  // A process ends after the idle time with no turn, card, subagent, background work or scheduled task. The
  // time is its class's (in view, not in view, under memory pressure: idleTime), counted from `from`.
  private armIdle(from = this.d.now()): void {
    this.clearIdle();
    if (!this.proc || this.crons.length) return;
    this.idleFrom = from;
    const cls = this.d.idleClass?.(this.id) ?? 'view';
    const wait = Math.max(0, idleTime(this.d.idleMs, cls) - (this.d.now() - from));
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.proc || this.state !== 'running' || this.status.working || this.crons.length) return;
      if (this.d.transcripts.facts(this.id)?.working) { this.armIdle(); return; }
      this.d.log('session.idleEnd', { sid: this.id, cls });
      this.state = 'ending';
      this.proc.end();
    }, wait);
    this.idleTimer.unref?.();
  }

  // Its idle class may have changed (the view moved, memory pressure began or ended): an armed idle end
  // counts the new time from the same start.
  idleChanged(): void {
    if (this.idleTimer) this.armIdle(this.idleFrom);
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  // Its process's pid (sdk.ts, the spawned CLI), null with none or under a fake query: the root of its tree
  // for resources.ts.
  get pid(): number | null {
    return this.proc?.cliPid ?? null;
  }

  // The Claude Code whose tree holds the session's background work: Synopia's, else the terminal's that holds
  // it (leftovers.ts reads that tree, and never signals it).
  get workRoot(): number | null {
    return this.pid ?? this.terminal?.pid ?? null;
  }

  // ---------- controls ----------

  // Esc, Esc in the main view: stops the foreground turn; background work and your `!` command keep
  // running (perTaskStopAffordance; a run stops in its shell view, R9.4, 2026-11-26). Messages the interrupt cancelled go back to the box. A
  // CLI without the cancel capability runs them afterwards, and the toast says so.
  async interrupt(by: By = null): Promise<void> {
    const proc = this.proc;
    if (!proc || !this.status.working) return;
    this.status.interrupted();
    this.interrupting = true;
    let r: InterruptResult;
    try {
      r = await proc.interrupt();
    } catch (e) {
      this.interrupting = false;
      this.status.interruptFailed(); // the next turn's result is its own, not "stopped"
      this.d.log('session.interruptFailed', { sid: this.id });
      this.toast(`Synopia couldn't interrupt Claude: ${String((e as Error)?.message ?? e).slice(0, 200)}`, by);
      return;
    }
    this.interrupting = false;
    this.d.log('session.interrupt', { sid: this.id, cancelQueued: r.cancelQueued, restored: r.restored.length, stillQueued: r.stillQueued });
    this.endCards();
    this.restore(r.restored, by);
    this.quietBangs(r.bangs ?? []);
    if (r.stillQueued) {
      const n = r.stillQueued;
      this.toast(`Interrupted. ${n === 1 ? 'Your queued message' : `${n} queued messages`} will still run: this Claude Code can't cancel ${n === 1 ? 'it' : 'them'}.`, by);
    }
  }

  // The model picker. Stored per session and passed at the next start; a running process gets
  // setModel (when the model changed) and applyFlagSettings for the effort.
  async setModel(model: string, effort: string | null): Promise<SendResult> {
    if (!model) return { ok: false, error: 'No model was chosen.' };
    const facts = this.d.transcripts.facts(this.id);
    const was = resolveModel(this.choiceOf(), { model: facts?.model ?? null, effort: facts?.effort ?? null });
    const choice: ModelChoice = { model, effort: effort || null };
    if (this.placeholder) this.choice = choice;
    else {
      this.d.store.state.models[this.id] = choice;
      this.d.store.changed();
    }
    this.d.publisher.setChoice(this.id, choice);
    this.d.log('sessions.setModel', { sid: this.id, model, effort: choice.effort ?? null, running: Boolean(this.proc) });
    const proc = this.proc;
    if (!proc || proc.done) return { ok: true, sid: this.id };
    try {
      if (model !== was.model) await proc.setModel(model === 'default' ? undefined : model);
      if ((choice.effort ?? null) !== was.effort || model !== was.model) await proc.setEffort(choice.effort ?? null);
    } catch (e) {
      this.d.log('session.setModelFailed', { sid: this.id });
      return { ok: false, error: `Synopia stored the model, but Claude didn't take it now: ${String((e as Error)?.message ?? e).slice(0, 200)}. It applies when the session starts again.` };
    }
    return { ok: true, sid: this.id };
  }

  // b, b (R9): the session's foreground Bash commands and subagents go to the background
  // (Query.backgroundTasks). The panel shows them from background_tasks_changed and the transcript;
  // only a failure has something to say.
  async background(): Promise<SendResult> {
    const proc = this.proc;
    if (!proc || proc.done) return { ok: false, error: 'Nothing could go to the background.' };
    let moved: boolean;
    try {
      moved = await proc.backgroundTasks();
    } catch {
      this.d.log('sessions.backgroundFailed', { sid: this.id });
      return { ok: false, error: 'Nothing could go to the background: background tasks are turned off for this session (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).' };
    }
    this.d.log('sessions.background', { sid: this.id, moved });
    return moved ? { ok: true, sid: this.id } : { ok: false, error: 'Nothing could go to the background.' };
  }

  // Esc, Esc in the shell view of Claude's background shell or monitor (R9.4, FR-BG-06, 2026-11-26): stopTask
  // with its task id. The task_notification that follows ends it in the panel and the transcript row. A leftover
  // one (no process, the CLI still lists it, 2026-12-01) takes it too: the stop closes the CLI's bookkeeping.
  async stopTask(toolUseId: string): Promise<SendResult> {
    const proc = this.proc, b = this.d.transcripts.get(this.id)?.getBackground(toolUseId);
    if (!b || (b.status !== 'running' && !b.leftover)) return { ok: false, error: 'That shell or monitor isn\'t running.' };
    if (!proc || proc.done || !b.taskId) return { ok: false, error: 'Synopia can\'t stop it: no process of Synopia\'s runs this session.' };
    try {
      await proc.stopTask(b.taskId);
    } catch (e) {
      return { ok: false, error: `Synopia couldn't stop it: ${String((e as Error)?.message ?? e).slice(0, 200)}` };
    }
    this.d.log('session.stopTask', { sid: this.id });
    return { ok: true, sid: this.id };
  }

  // f, f (R9.8): the queued messages go now, the draft (if any) as from the box. The route is
  // nowRoute's; the queued messages stay in the CLI's queue and the turn changes so it drains. A
  // just-started step is waited for (its task_started, NOW_WAIT_MS at most). An error only when
  // nothing could be done; the draft then stays the page's.
  async sendNow(draft: { text: string; images: Image[]; uuid?: string } | null, by: By = null): Promise<SendResult> {
    const has = Boolean(draft && (draft.text.trim() || draft.images.length));
    if (has) { const bad = imageError(draft!.images); if (bad) return { ok: false, error: bad }; }
    const deadline = this.d.now() + NOW_WAIT_MS;
    let r = this.route(has);
    while (r.kind === 'wait' && this.d.now() < deadline) {
      await new Promise((ok) => setTimeout(ok, NOW_POLL_MS));
      r = this.route(has);
    }
    this.d.log('session.sendNow', { sid: this.id, route: r.kind, queued: this.status.queuedCount, steps: 'ids' in r ? r.ids.length : 0, draft: has });
    if (r.kind === 'none') return { ok: false, error: r.error };
    if (r.kind === 'wait') return { ok: false, error: 'Claude\'s step can\'t go to the background yet. Your messages stay queued.' };
    const proc = this.proc!;
    try {
      if (r.kind === 'background') {
        let moved = false;
        for (const id of r.ids) moved = (await proc.backgroundTasks(id)) || moved;
        if (!moved) return { ok: false, error: 'Claude\'s step couldn\'t go to the background. Your messages stay queued.' };
      } else if (r.kind === 'interrupt') {
        this.status.hurried(); // no Stop: the queued messages run next, and the queue isn't given back
        const msg = this.stream.writing();
        await proc.interruptKeepingQueue();
        this.d.transcripts.setAside(this.id, msg); // the live line stays, struck through (R9.8)
      }
    } catch {
      this.status.interruptFailed();
      this.d.log('session.sendNowFailed', { sid: this.id, route: r.kind });
      return { ok: false, error: r.kind === 'background' ? 'Nothing could go to the background: background tasks are turned off for this session (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).' : 'Synopia couldn\'t change Claude\'s turn. Your messages stay queued.' };
    }
    return has ? this.send(draft!.text, draft!.images, draft!.uuid, by, r.kind === 'now') : { ok: true, sid: this.id };
  }

  private route(draft: boolean): NowRoute {
    const proc = this.proc;
    return nowRoute({
      driven: Boolean(proc) && !proc!.done && this.state === 'running' && !this.terminalHolds,
      working: this.status.working, cards: this.cards.size, queued: this.status.queuedCount, draft,
      fg: this.d.transcripts.foreground(this.id),
    });
  }

  // A card's answer settles its canUseTool request (cards.ts); held messages go after the last card.
  answer(requestId: string, answer: CardAnswer): SendResult {
    const r = this.cards.answer(requestId, answer);
    if ('error' in r) return { ok: false, error: r.error };
    this.d.log('sessions.answer', { sid: this.id, behavior: r.result.behavior, rules: r.rules.length });
    return { ok: true, sid: this.id };
  }

  // ---------- a terminal holds the session (R3.2) ----------

  // Your message stays in the box (the page keeps it) until the take-over is done. A newer one
  // replaces it while it waits.
  private queueTakeover(m: Prompt): SendResult {
    if (this.state === 'takingOver') return { ok: false, error: 'Synopia is already taking it back from the terminal.' };
    this.takeover = { ...m, inBox: true };
    this.status.setTakeover('waiting');
    this.d.log('takeover.queued', { sid: this.id, pid: this.terminal?.pid ?? null });
    this.tryTakeover();
    return { ok: true, sid: this.id };
  }

  // Esc or an edit in the box: the message no longer waits for the terminal.
  cancelTakeover(): SendResult {
    if (!this.takeover || this.state === 'takingOver') return { ok: true, sid: this.id };
    this.takeover = null;
    this.status.setTakeover(null);
    this.d.log('takeover.cancelled', { sid: this.id });
    return { ok: true, sid: this.id };
  }

  // The CLI runs nothing: idle by its pid file, and no turn, card, subagent or background work in the transcript.
  private terminalIdle(t: Terminal): boolean {
    const r = this.d.transcripts.running(this.id);
    return t.status === 'idle' && !r.turn && !r.ask && r.agents === 0 && !this.d.transcripts.facts(this.id)?.working;
  }

  private tryTakeover(): void {
    if (!this.takeover || this.state === 'takingOver') return;
    const t = this.terminal;
    if (!t) { this.finishTakeover(); return; } // it exited by itself
    if (!this.terminalIdle(t)) return; // waits for it
    this.state = 'takingOver';
    this.status.setTakeover('taking');
    void this.runTakeover(t);
  }

  private async runTakeover(seen: Terminal): Promise<void> {
    const terminals = this.d.terminals;
    const fresh = terminals ? terminals.recheck(this.id) : null;
    if (fresh && (fresh.pid !== seen.pid || !this.terminalIdle(fresh))) {
      // the race: it became busy (or another CLI took it) at the last check
      this.terminal = fresh;
      this.state = 'yielded';
      this.status.setTerminal(fresh.pid);
      this.status.setTakeover('waiting');
      this.d.log('takeover.raced', { sid: this.id, pid: fresh.pid });
      return;
    }
    if (fresh && terminals) {
      this.d.log('takeover.end', { sid: this.id, pid: fresh.pid });
      const ok = await terminals.end(fresh, takeoverNote(this.id, new Date(this.d.now())), this.id);
      if (this.closed) return;
      if (!ok) {
        const waitingBy = this.takeover?.by ?? null;
        this.takeover = null;
        this.state = 'yielded';
        this.status.setTakeover(null);
        this.d.log('takeover.noExit', { sid: this.id, pid: fresh.pid });
        this.toast(`The terminal's Claude Code (pid ${fresh.pid}) didn't exit, so Synopia left it running. Your message is still in the box.`, waitingBy);
        return;
      }
    }
    this.terminal = null;
    this.state = 'idle';
    this.status.setTerminal(0);
    this.finishTakeover();
  }

  // The terminal is gone: the message goes, as any other. The take-over mark clears after the send,
  // so the page sees the turn start and the mark go together (and then clears the box).
  private finishTakeover(): void {
    const m = this.takeover;
    if (!m) return;
    this.takeover = null;
    const r = this.deliver(m);
    if (this.takeover) return; // back to waiting: another terminal took it at the last check
    this.status.setTakeover(null);
    this.d.log('takeover.done', { sid: this.id, ok: r.ok });
    if (!r.ok) this.toast(r.error, m.by);
  }

  // The terminals changed (sessions.ts passes this session's holder): a terminal appeared (yield),
  // its status changed (a waiting take-over may go now), or it exited (Synopia's again, quietly).
  terminalChanged(t: Terminal | null): void {
    if (this.placeholder || this.state === 'takingOver') return;
    if (t && !this.terminal) this.yieldTo(t);
    else if (t && this.terminal) {
      this.terminal = t;
      this.status.setTerminal(t.pid);
      this.tryTakeover();
    } else if (!t && this.terminal) {
      this.terminal = null;
      this.state = 'idle';
      this.status.setTerminal(0);
      this.d.log('terminal.gone', { sid: this.id });
      this.feedRunning();
      this.tryTakeover();
    } else this.feedRunning(); // the first scan: now it is known that no terminal holds it
  }

  // A terminal took the session: its turn (if one runs) is interrupted, then its process ends.
  // Messages held behind a card or waiting for the process go back to the box.
  private yieldTo(t: Terminal): void {
    const had = this.terminal;
    this.terminal = t;
    this.status.setTerminal(t.pid);
    const proc = this.proc;
    const waiting = this.queue.splice(0);
    this.state = 'yielded';
    if (had) return;
    this.d.log('terminal.took', { sid: this.id, pid: t.pid, running: Boolean(proc) });
    this.giveBack(waiting.filter((m): m is Prompt => m.kind === 'prompt'));
    if (!proc) return;
    const working = this.status.working;
    this.proc = null; // its exit is no failure
    this.ownEnd = this.d.now();
    this.clearIdle();
    this.clearStream();
    this.endCards();
    this.ended();
    this.status.processEnded(false);
    this.feedRunning();
    void (async () => {
      if (working && !proc.done) {
        try {
          await Promise.race([proc.interrupt(), new Promise((r) => setTimeout(r, YIELD_INTERRUPT_MS))]);
        } catch { /* it ends below either way */ }
      }
      this.closeProc(proc);
    })();
  }

  // A process ends now with its whole tree (sdk.ts close, reap.ts); the counts are logged.
  private closeProc(proc: SessionProcess): void {
    void proc.close().then((r) => {
      if (r?.n) this.d.log('session.treeEnded', { sid: this.id, n: r.n, continued: r.continued, killed: r.killed });
    });
  }

  // ---------- from the transcripts ----------

  // What runs by the transcript changed (R8.2): subagents and forks make it working, and so does a
  // main turn another process runs.
  runningChanged(r: Running): void {
    this.feedRunning(r);
    const ask = r.ask?.toolUseId ?? '';
    if (ask !== this.askId) { this.askId = ask; this.d.onWaiting?.(this.id); }
    this.tryTakeover(); // the terminal's turn may have ended in its transcript
  }

  // The transcript's main turn counts only with no process of ours, and only for records written
  // after ours ended (an open turn our own process left behind is not someone else's). With no
  // process holding the session at all, what the transcript shows running ended with the process
  // that wrote it (after a restart, a crash, a terminal that quit): as of its last record.
  private feedRunning(r: Running = this.d.transcripts.running(this.id)): void {
    const { transcripts } = this.d;
    if (this.unheld() && (r.turn || r.agents > 0 || r.ask || transcripts.facts(this.id)?.working)) {
      const at = transcripts.lastAt(this.id);
      if (at > 0) {
        this.d.log('session.unheld', { sid: this.id });
        transcripts.processEnded(this.id, at);
        r = transcripts.running(this.id);
      }
    }
    this.status.setRunning(r, !this.proc && r.lastAt > this.ownEnd);
  }

  // No process holds the session: none of ours (nor one starting), and no other Claude Code (a
  // terminal's or any other) by a finished scan of the pid files (cli-terminals.ts `free`). Not
  // known counts as held.
  private unheld(): boolean {
    return !this.placeholder && !this.proc && this.state === 'idle' && !this.terminal && this.d.terminals?.free?.(this.id) === true;
  }

  // An assistant record of the main conversation landed: its preview block goes.
  landed(messageId: string, types: string[]): void {
    if (this.stream.land(messageId, types)) this.pushStream(true);
  }

  private pushStream(now: boolean): void {
    if (now) {
      if (this.streamTimer) clearTimeout(this.streamTimer);
      this.streamTimer = null;
      this.d.publisher.setStream(this.id, this.stream.text());
      return;
    }
    if (this.streamTimer) return;
    this.streamTimer = setTimeout(() => {
      this.streamTimer = null;
      this.d.publisher.setStream(this.id, this.stream.text());
    }, STREAM_MS);
  }

  private clearStream(): void {
    if (this.stream.clear() || this.streamTimer) this.pushStream(true);
  }

  // ---------- what the page shows of it: queued messages and the `!` run ----------

  // A message the process took: the page shows it pending (queued while a turn runs, R5.5) until
  // its prompt lands in the transcript. Not one held behind a card.
  private sent(uuid: string, text: string, images: number, pics: Image[], queued: boolean): void {
    if (this.outbox.some((o) => o.id === uuid)) return;
    const imgs = pics.map((p, i) => ({ ref: `queued:${uuid}:${i}`, mediaType: p.mediaType, ...imageSize(p.mediaType, p.data) }));
    this.outbox.push({ id: uuid, text, images, ...(imgs.length ? { imgs } : {}), at: Date.now(), queued, pics });
    this.d.publisher.changed(this.id);
  }

  private shownOutbox(): QueuedMessage[] {
    return this.outbox.map(({ id, text, images, imgs, landed, queued }) => ({ id, text, images, ...(imgs ? { imgs } : {}), ...(landed ? { landed } : {}), queued }));
  }

  // GET /api/image with ref `queued:<id>:<n>`: a queued message's pasted image, while it is in the outbox.
  queuedImage(ref: string): { status: 200; type: string; body: Buffer } | { status: 404 } {
    const m = /^queued:([^:]+):(\d+)$/.exec(ref), im = m ? this.outbox.find((o) => o.id === m[1])?.pics[+m[2]] : undefined;
    return im ? { status: 200, type: im.mediaType, body: Buffer.from(im.data, 'base64') } : { status: 404 };
  }

  // Before each flush (publisher.ts), with the main items that just changed.
  private landedItems(items: Item[]): void {
    this.settleOutbox(items);
    this.settleBang(items);
  }

  // Drops the messages that landed in an earlier flush (the page has their prompt by now), then
  // matches the new prompt items to the queued ones, oldest first, by uuid or by text (a message sent
  // during a turn lands as a `queued_command` record of its own uuid, docs/Claude Code transcripts.md
  // "Messages sent during a turn").
  private settleOutbox(items: Item[]): void {
    if (!this.outbox.length) return;
    this.outbox = this.outbox.filter((o) => !o.landed);
    if (!items.length || !this.outbox.length) return;
    for (const it of items) {
      if (it.k !== 'you' || this.outbox.some((q) => q.landed === it.id)) continue;
      const o = this.outbox.find((q) => !q.landed && (q.id === it.id || landsAs(q, it)));
      if (o) o.landed = it.id;
    }
    if (this.outbox.some((o) => o.landed)) this.laterOutbox(1000);
  }

  // A flush after `ms`, once: landed messages leave, and unlanded ones after the grace.
  private laterOutbox(ms: number): void {
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = null;
      if (this.closed) return;
      if (queuesBehind(this.status.status)) { this.d.publisher.changed(this.id); return; }
      if (Date.now() - this.status.at >= OUTBOX_GRACE_MS - 50) this.outbox = this.outbox.filter((o) => o.landed);
      this.d.publisher.changed(this.id);
      if (this.outbox.length) this.laterOutbox(OUTBOX_GRACE_MS);
    }, ms);
    this.outboxTimer.unref?.();
  }

  // Bash mode: the `!` command's run, while it runs and until its records land.
  private setBang(run: BangRun): void {
    this.shownBang = { ...run };
    this.settleBang(this.d.transcripts.get(this.id)?.items.slice(-8) ?? []); // its records may be in already
    this.d.publisher.changed(this.id);
  }

  // A run that landed in an earlier flush goes (the page has its item by now); a finished one lands
  // as the bash item of its uuid, or of its command written no earlier than it started.
  private settleBang(items: Item[]): void {
    const b = this.shownBang;
    if (!b || b.running) return;
    if (b.landed && !items.some((i) => i.id === b.landed)) { this.shownBang = null; return; }
    for (const it of items) {
      if (it.k !== 'bang' || !it.sh) continue;
      const ts = it.ts ? Date.parse(it.ts) : NaN;
      if (it.id === b.id || (it.cmd === b.cmd && !(ts < b.at - 2000))) {
        b.landed = it.id;
        const r = this.bangs.find((x) => x.id === b.id) as ShownBang | undefined;
        if (r) r.landed = it.id; // the panel's row keeps it after the shown run goes
        return;
      }
    }
  }

  // ---------- the end ----------

  // Close (R3.6): its process ends now, background work included, and its `!` command, cards and
  // "Always allow" rules go. Returns whether a process ran.
  close(): boolean {
    this.closed = true;
    this.clearIdle();
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    if (this.streamTimer) clearTimeout(this.streamTimer);
    const proc = this.proc;
    this.proc = null; // its exit is no failure
    this.state = 'idle';
    this.queue = [];
    this.held = [];
    this.heldBangs = [];
    this.notes = [];
    this.bang?.kill();
    this.bang = null;
    this.cards.close();
    if (proc) {
      this.closeProc(proc);
      this.ended();
    }
    return Boolean(proc && !proc.done);
  }

  // Quit: the process ends now; its exit runs nothing (no toast, no next process).
  stop(): void {
    this.closed = true;
    this.clearIdle();
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    if (this.streamTimer) clearTimeout(this.streamTimer);
    this.bang?.kill();
    const proc = this.proc;
    this.proc = null;
    this.state = 'idle';
    if (proc) {
      this.closeProc(proc);
      this.ended();
    }
  }
}

type Msg = { type: string; subtype?: string; [k: string]: unknown };

// The images a prompt's content sends, in its order (userContent: the order of their tags).
function sentImages(content: Content): Image[] {
  if (typeof content === 'string') return [];
  return content.flatMap((b) => (b.type === 'image' && b.source.type === 'base64' ? [{ mediaType: b.source.media_type, data: b.source.data }] : []));
}

// Whether a prompt item is a queued message: written no earlier than it was sent (2 s of clock
// slack), with its text (the transcript cuts a long one) or, for images alone, no text.
function landsAs(q: Outbox, it: Item): boolean {
  const ts = it.ts ? Date.parse(it.ts) : NaN;
  if (ts < q.at - 2000) return false;
  const text = (it.text ?? '').replace(/\n\n\[cut: message continues\]$/, '').trim(), sent = q.text.trim();
  return text ? sent === text || (sent.startsWith(text) && it.text !== text) : q.images > 0 && !sent && Boolean(it.images);
}

// The streaming preview: text deltas of the main conversation, per message id
// and block index, until that block's record lands in the JSONL.
export class StreamPreview {
  private blocks: { msg: string; index: number; type: string; text: string }[] = [];
  private msg = '';

  // Returns true when the preview text changed.
  event(m: { event: unknown; parent_tool_use_id: string | null }): boolean {
    if (m.parent_tool_use_id) return false; // a subagent's
    const ev = m.event as { type?: string; index?: number; message?: { id?: string }; content_block?: { type?: string; text?: string }; delta?: { type?: string; text?: string } };
    if (ev.type === 'message_start') {
      this.msg = ev.message?.id ?? '';
      return false;
    }
    if (ev.type === 'content_block_start' && typeof ev.index === 'number') {
      const type = ev.content_block?.type ?? '';
      this.blocks.push({ msg: this.msg, index: ev.index, type, text: type === 'text' ? ev.content_block?.text ?? '' : '' });
      return Boolean(ev.content_block?.text);
    }
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.index === 'number') {
      const b = this.blocks.find((x) => x.msg === this.msg && x.index === ev.index);
      if (!b) return false;
      b.text += ev.delta.text ?? '';
      return true;
    }
    return false;
  }

  // An assistant record landed: the CLI writes one per finished block, with the message's id.
  // It takes the oldest preview block of that message with the same block type.
  land(msg: string, types: string[]): boolean {
    let changed = false;
    for (const type of types) {
      const i = this.blocks.findIndex((b) => b.msg === msg && b.type === type);
      if (i === -1) continue;
      changed ||= Boolean(this.blocks[i].text);
      this.blocks.splice(i, 1);
    }
    return changed;
  }

  // The message whose text is being streamed, if any text came: the reply an interrupt cuts short.
  writing(): string | null {
    return this.blocks.some((b) => b.msg === this.msg && b.text) ? this.msg || null : null;
  }

  clear(): boolean {
    const had = this.text() !== null;
    this.blocks = [];
    return had;
  }

  text(): string | null {
    const t = this.blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n\n');
    return t || null;
  }
}
