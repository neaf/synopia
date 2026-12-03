// One fake of the SDK surface sdk.ts consumes (query and listSessions), for every backend test.
// Each query() call is recorded: its options, the user messages it read, and its control calls.
// The test drives the process's output with emit() and end(). The process ends when its input
// closes (once its `exit` gate settles, when a test set one), when close() is called, or when its abortController aborts.
import type { ModelInfo, Options, SDKMessage, SDKSessionInfo, SDKUserMessage, SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn, Sdk } from '../../src/sdk.ts';

// An async-iterable channel: the fake CLI's output.
export function channel<T>() {
  const buf: T[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  let fail: Error | null = null;
  return {
    push(m: T) { if (done) return; buf.push(m); wake?.(); wake = null; },
    end(err?: Error) { if (done) return; done = true; fail = err ?? null; wake?.(); wake = null; },
    get ended() { return done; },
    async *[Symbol.asyncIterator](): AsyncGenerator<T> {
      while (true) {
        while (buf.length) yield buf.shift() as T;
        if (fail) throw fail;
        if (done) return;
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
}

export type FakeCall = {
  options: Options;
  inputs: SDKUserMessage[];
  out: ReturnType<typeof channel<SDKMessage>>;
  closed: boolean;
  interrupts: unknown[]; // the argument of each interrupt() call
  reply: { still_queued: string[]; cancelled?: string[] } | undefined; // what interrupt() returns
  controls: [string, unknown][]; // setModel, applyFlagSettings, backgroundTasks
  inputClosed?: boolean; // the process read its input to the end (an idle end closed it)
  exit?: Promise<unknown>; // set by a test: once the input closed, the process ends only when this settles
  background?: boolean | Error; // what backgroundTasks() returns or throws (default true)
};

export type FakeOptions = {
  // Each user message the process reads; the writer's fake replies here.
  onInput?: (call: FakeCall, m: SDKUserMessage) => void | Promise<void>;
  // The menu calls; without them the query has no supportedCommands/supportedModels.
  commands?: () => Promise<SlashCommand[]>;
  models?: () => Promise<ModelInfo[]>;
  sessions?: SDKSessionInfo[]; // what listSessions() gives
  events?: string[]; // 'start', 'interrupt' and 'close' are pushed here, in order
};

export const emit = (c: FakeCall, m: object) => c.out.push(m as SDKMessage);

// Waits until `ok()` is truthy, polling every 2 ms: a wait on what the test needs, not a sleep of a guessed length.
// `ms` only guards against a hang.
export async function until(ok: () => unknown, ms = 10_000, what = 'a condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

// A fake clock for code that times itself (an idle end, a debounce, a spacing): node:test's mock timers for
// setTimeout and Date, from the test context. `advance` lets the pending promise work run (setImmediate stays
// real), moves the clock, then lets what the timers started run. So 120 ms is 120 ms of the fake clock, whatever a
// loaded machine does to real timers. Enable it before the code under test is built (it may keep Date.now).
type Clock = { mock: { timers: { enable: (o: { apis: ('setTimeout' | 'Date')[]; now?: number }) => void; tick: (ms: number) => void } } };
export const fakeClock = (t: Clock) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-30T09:00:00Z') });
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
export const advance = async (t: Clock, ms: number) => { await settle(); t.mock.timers.tick(ms); await settle(); };

// A result message, `success` with `reply` as its text, else the given subtype.
export const result = (reply: string, subtype = 'success', extra: object = {}) =>
  ({ type: 'result', subtype, is_error: subtype !== 'success', ...(subtype === 'success' ? { result: reply } : { errors: [] }), ...extra }) as unknown as SDKMessage;

export function fakeQuery(o: FakeOptions = {}) {
  const calls: FakeCall[] = [];
  const fn: QueryFn = ({ prompt, options }) => {
    const out = channel<SDKMessage>();
    const call: FakeCall = { options, inputs: [], out, closed: false, interrupts: [], reply: { still_queued: [] }, controls: [] };
    calls.push(call);
    o.events?.push('start');
    options.abortController?.signal.addEventListener('abort', () => out.end(new Error('aborted')), { once: true });
    void (async () => {
      for await (const m of prompt) {
        call.inputs.push(m);
        await o.onInput?.(call, m);
      }
      call.inputClosed = true;
      if (call.exit) await call.exit.catch(() => {});
      out.end(); // the input closed: the process ends after its turn
    })();
    return Object.assign(out, {
      close: () => { call.closed = true; o.events?.push('close'); out.end(); },
      interrupt: async (req?: { cancelQueued?: boolean }) => { call.interrupts.push(req); o.events?.push('interrupt'); return call.reply; },
      setModel: async (m?: string) => { call.controls.push(['setModel', m]); },
      applyFlagSettings: async (x: unknown) => { call.controls.push(['applyFlagSettings', x]); },
      backgroundTasks: async (id?: string) => {
        call.controls.push(['backgroundTasks', id]);
        if (call.background instanceof Error) throw call.background;
        return call.background ?? true;
      },
      ...(o.commands && o.models ? { supportedCommands: o.commands, supportedModels: o.models } : {}),
    });
  };
  const sdk: Sdk = { query: fn, listSessions: async () => o.sessions ?? [] };
  return { calls, fn, sdk };
}
