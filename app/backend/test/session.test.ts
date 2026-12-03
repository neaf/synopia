// One session's state machine (session.ts): the states a process goes through, the start check, the
// end at quit, an id swap onto an open id, the total image size, and the one model resolver.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transcripts } from '../src/transcripts.ts';
import { Publisher } from '../src/publisher.ts';
import { Sessions } from '../src/sessions.ts';
import { IDLE_AWAY_MS, IDLE_MS, IDLE_PRESSED_MS, idleTime, resolveModel } from '../src/session.ts';
import type { Harness, IdleClass, TerminalSource } from '../src/session.ts';
import type { Terminal } from '../src/cli-terminals.ts';
import { MAX_TOTAL_IMAGE_BYTES, imageError } from '../src/sdk.ts';
import { emit, fakeQuery, until, fakeClock, advance } from './support/fake-query.ts';
import { openStore } from '../src/store.ts';
import type { Client } from '../src/server.ts';

type Msg = { t: string; [k: string]: unknown };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const SID = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const RESULT = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed' };
const term = (pid = 777): Terminal => ({ pid, sessionId: SID, procStart: 'Tue Nov 24 10:02:03 2026', cwd: '/tmp/x', status: 'busy', statusUpdatedAt: 1 });

// `confirm`: the start check's answer, resolved by the test.
function setup(o: { idleMs?: number; idleClass?: (sid: string) => IdleClass; open?: string[]; confirm?: boolean; onSignedOut?: (sid: string, cwd: string, on: boolean) => void; harness?: () => Harness } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-session-'));
  const claudeDir = path.join(root, 'claude');
  const cwd = path.join(root, 'scratch');
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const got: Msg[] = [];
  const c: Client = { send: (m) => got.push(JSON.parse(JSON.stringify(m))), close: () => {} };
  const store = openStore(path.join(root, 'state'), { minIntervalMs: 0 });
  for (const id of o.open ?? [SID]) store.state.open.push({ id, cwd, openedAt: 1, closedAt: null });
  const transcripts = new Transcripts({ claudeDir, home: root, pollMs: 0, watch: false });
  const publisher = new Publisher({ transcripts, clients: () => new Set([c]), home: root, recheckMs: 0 });
  const q = fakeQuery();
  const logs: string[] = [];
  const fields: [string, Record<string, unknown>][] = [];
  const checks: ((t: Terminal | null) => void)[] = [];
  const terminals: TerminalSource = {
    holder: () => null,
    recheck: () => null,
    onChange: () => {},
    end: async () => true,
    ...(o.confirm ? { confirm: () => new Promise<Terminal | null>((r) => checks.push(r)) } : {}),
  };
  const log = (e: string, f: Record<string, unknown> = {}) => { logs.push(e); fields.push([e, f]); };
  const sessions = new Sessions({ store, transcripts, publisher, sdk: q.sdk, home: root, idleMs: o.idleMs, idleClass: o.idleClass, terminals, log, onSignedOut: o.onSignedOut, harness: o.harness });
  sessions.start();
  const take = (t: string) => { const out = got.filter((m) => m.t === t); for (const m of out) got.splice(got.indexOf(m), 1); return out; };
  const last = () => [...got].reverse().find((m) => m.t === 'session' && m.id === SID) as { state: { status: string; word: string; detail: Record<string, unknown> } } | undefined;
  return { sessions, store, transcripts, publisher, q, logs, fields, checks, take, last, s: () => sessions.get(SID)! };
}

// ---------- the bundled harness (FR-HAR-02, FR-HAR-04) ----------

const PLUGIN = { path: '/app/Resources/harness', name: 'harness', skills: ['greet', 'kit-common'], agents: ['helper'] };

test('session: every process start, a resume included, loads the plugin with its append; the log names the parts, never the text', async () => {
  let rules = true;
  const t = setup({ idleMs: 30, harness: () => ({ plugin: PLUGIN, append: { text: rules ? 'names\n\nrules' : 'names', rules, decisions: 0 } }) });
  t.s().send('one');
  const first = t.q.calls[0].options;
  assert.deepEqual(first.plugins, [{ type: 'local', path: PLUGIN.path }]);
  assert.deepEqual(first.disallowedTools, ['Agent(helper)']);
  assert.deepEqual(first.settings, { bashEditDiffEnabled: true, skillOverrides: { greet: 'off', 'kit-common': 'off' } });
  assert.deepEqual(first.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'names\n\nrules', snapshot: false });
  emit(t.q.calls[0], RESULT);
  await until(() => t.q.calls[0].out.ended && t.s().phase === 'idle', 10_000, 'the idle end'); // the process ended
  rules = false; // your CLAUDE.md now holds the rules: the next process takes the change
  t.s().send('two');
  const second = t.q.calls[1].options;
  assert.equal(second.resume, SID);
  assert.deepEqual(second.plugins, first.plugins, 'a resume loads it too');
  assert.equal((second.systemPrompt as { append: string }).append, 'names');
  assert.deepEqual(t.fields.filter(([e]) => e === 'harness.append').map(([, f]) => [f.rules, f.decisions, f.names]), [['used', 0, true], ['skipped', 0, true]]);
  assert.ok(!JSON.stringify(t.fields).includes('rules\\n'), 'never the text');
  t.sessions.stop();
});

test('session: no bundle, no plugin and no system prompt', () => {
  const t = setup();
  t.s().send('one');
  const o = t.q.calls[0].options;
  assert.deepEqual([o.plugins, o.disallowedTools, o.systemPrompt], [undefined, undefined, undefined]);
  t.sessions.stop();
});

test('session: the plugin\'s load errors are logged with a count and toasted once per daemon; other plugins\' are not', async () => {
  const t = setup({ open: [SID, OTHER], harness: () => ({ plugin: PLUGIN, append: { text: 'names', rules: false, decisions: 0 } }) });
  t.sessions.get(SID)!.send('one');
  t.sessions.get(OTHER)!.send('two');
  const errors = [
    { plugin: 'corp@managed', type: 'generic-error', message: 'not ours' },
    { plugin: 'harness@inline', type: 'manifest-validation-error', message: 'bad\u0007 agent' },
  ];
  emit(t.q.calls[0], { type: 'system', subtype: 'init', session_id: SID, plugin_errors: errors });
  emit(t.q.calls[1], { type: 'system', subtype: 'init', session_id: OTHER, plugin_errors: errors });
  emit(t.q.calls[1], { type: 'system', subtype: 'init', session_id: OTHER, plugin_errors: [errors[0]] });
  await tick();
  assert.deepEqual(t.take('toast').map((m) => m.text), ["The bundled harness didn't load: bad agent"]);
  assert.deepEqual(t.fields.filter(([e]) => e === 'harness.pluginErrors').map(([, f]) => f.n), [1, 1]);
  t.sessions.stop();
});

test('session: idle, running, ending at the idle end, idle at the exit, then running again', async () => {
  const t = setup({ idleMs: 30 });
  assert.equal(t.s().phase, 'idle');
  t.sessions.get(SID)!.send('one');
  assert.equal(t.s().phase, 'running');
  emit(t.q.calls[0], RESULT);
  await until(() => t.q.calls[0].out.ended, 10_000, 'the idle end'); // the idle end closed its input
  await until(() => t.s().phase === 'idle', 10_000, 'idle at the exit');
  t.sessions.get(SID)!.send('two');
  assert.equal(t.s().phase, 'running');
  assert.equal(t.q.calls.length, 2);
  assert.equal(t.q.calls[1].options.resume, SID);
  t.sessions.stop();
});

test('idle end by view and pressure (2026-11-30): 30 min in view, 10 not, 2 under pressure; a shorter idleMs caps all', () => {
  assert.deepEqual([IDLE_MS, IDLE_AWAY_MS, IDLE_PRESSED_MS].map((ms) => ms / 60_000), [30, 10, 2]);
  assert.deepEqual((['view', 'away', 'pressed'] as const).map((c) => idleTime(IDLE_MS, c) / 60_000), [30, 10, 2]);
  assert.deepEqual((['view', 'away', 'pressed'] as const).map((c) => idleTime(30, c)), [30, 30, 30]);
});

test('session: the idle end follows its class, counted from the turn\'s end when the class changes (2026-11-30)', async (tc) => {
  fakeClock(tc);
  let cls: IdleClass = 'view';
  const asked: string[] = [];
  const t = setup({ idleMs: 120, idleClass: (sid) => { asked.push(sid); return cls; } });
  const s = t.sessions.get(SID)!;
  s.send('one');
  emit(t.q.calls[0], RESULT);
  await advance(tc, 40);
  assert.equal(t.q.calls[0].out.ended, false, 'in view: 120 ms');
  assert.ok(asked.includes(SID), 'its class was asked');
  cls = 'away';
  t.sessions.idleChanged(); // away is capped by the same 120 ms here: the time still counts from the turn's end
  await advance(tc, 40);
  assert.equal(t.q.calls[0].out.ended, false);
  await advance(tc, 40);
  assert.equal(t.q.calls[0].out.ended, true, 'ended 120 ms after the turn, not after the change');
  t.sessions.stop();
});

// The Stop hook's `session_crons` (docs/Agent SDK.md, "Scheduled tasks"): what a turn's end gives the hook.
const stopHook = (c: { options: { hooks?: Record<string, { hooks: ((i: unknown, id: undefined, o: { signal: AbortSignal }) => Promise<unknown>)[] }[]> } }, crons: unknown[], extra: object = {}) =>
  Promise.all((c.options.hooks?.Stop ?? []).flatMap((m) => m.hooks.map((h) => h({ hook_event_name: 'Stop', session_crons: crons, ...extra }, undefined, { signal: new AbortController().signal }))));
const CRON = { id: 'a1b2c3d4', schedule: '0 9,14 * * 1-5', recurring: true, prompt: 'Look at the overnight build.' };

test('session: a scheduled task keeps the process past the idle time; with none left the idle end applies again (2026-11-30)', async (tc) => {
  fakeClock(tc);
  const t = setup({ idleMs: 30 });
  t.sessions.get(SID)!.send('make a schedule');
  const c = t.q.calls[0];
  assert.ok(c.options.hooks?.Stop?.length, 'a Stop hook reads the scheduled tasks');
  await stopHook(c, [CRON]);
  emit(c, RESULT);
  await advance(tc, 60);
  assert.equal(c.out.ended, false, 'no idle end while a task is scheduled');
  assert.deepEqual(t.s().scheduled, [CRON]);
  const meta = t.take('session').filter((m) => m.id === SID).at(-1) as { crons?: unknown[] };
  assert.deepEqual(meta.crons, [CRON], 'the page gets the task');
  // a subagent's Stop changes nothing; the task fires and is deleted in that turn
  await stopHook(c, [], { agent_id: 'a0' });
  assert.equal(t.s().scheduled.length, 1);
  emit(c, { type: 'system', subtype: 'init', session_id: SID });
  await stopHook(c, []);
  emit(c, RESULT);
  await advance(tc, 60);
  assert.equal(c.out.ended, true, 'the idle end, once no task is left');
  await advance(tc, 5);
  assert.deepEqual(t.s().scheduled, []);
  assert.ok(t.logs.includes('session.crons'));
  t.sessions.stop();
});

test('session: the start check runs first; messages wait in starting, then go in order (FR-SES-11)', async () => {
  const t = setup({ confirm: true });
  assert.equal(t.sessions.get(SID)!.send('one').ok, true);
  assert.equal(t.sessions.get(SID)!.send('two').ok, true);
  assert.equal(t.s().phase, 'starting');
  assert.equal(t.q.calls.length, 0, 'no process before the check answers');
  t.checks[0](null);
  await tick();
  assert.equal(t.s().phase, 'running');
  assert.equal(t.q.calls.length, 1);
  assert.deepEqual(t.q.calls[0].inputs.map((m) => m.message.content), ['one', 'two']);
  assert.equal(t.last()?.state.status, 'busy');
  t.sessions.stop();
});

test('session: a terminal the start check finds keeps the messages in the box, read-only, with a toast', async () => {
  const t = setup({ confirm: true });
  t.take('restore');
  t.sessions.get(SID)!.send('hello');
  t.checks[0](term(4321));
  await tick();
  assert.equal(t.q.calls.length, 0, 'one writer: no process');
  assert.equal(t.s().phase, 'yielded');
  assert.deepEqual(t.take('restore').map((m) => m.texts), [['hello']]);
  assert.match(String(t.take('toast')[0]?.text), /terminal holds this session \(pid 4321\)/);
  assert.equal(t.last()?.state.detail.terminal, 4321);
});

test('session: a close while the start check runs starts nothing', async () => {
  const t = setup({ confirm: true });
  t.sessions.get(SID)!.send('hello');
  t.sessions.close(SID);
  t.checks[0](null);
  await tick();
  assert.equal(t.q.calls.length, 0);
});

test('session: after quit a process exit runs nothing: no toast, no next process', async () => {
  const t = setup({ idleMs: 30 });
  t.sessions.get(SID)!.send('one');
  let exit!: () => void;
  t.q.calls[0].exit = new Promise<void>((r) => { exit = r; }); // the process goes after its input closes, when the test lets it
  emit(t.q.calls[0], RESULT);
  await until(() => t.q.calls[0].inputClosed, 10_000, 'the idle end');
  assert.equal(t.s().phase, 'ending');
  t.sessions.get(SID)!.send('for the next process');
  t.take('toast');
  t.sessions.stop();
  exit();
  await until(() => t.s().phase !== 'ending', 10_000, 'the exit');
  await tick(20);
  assert.equal(t.q.calls.length, 1, 'the queued message starts no process during the quit');
  assert.equal(t.take('toast').length, 0);
  assert.notEqual(t.last()?.state.status, 'failed');
});

test('session: an id swap onto another open session is refused, logged and toasted', async () => {
  const t = setup({ open: [SID, OTHER] });
  t.sessions.get(SID)!.send('hello');
  emit(t.q.calls[0], { type: 'conversation_reset', new_conversation_id: OTHER });
  await tick();
  assert.ok(t.logs.includes('sessions.swapRefused'));
  assert.match(String(t.take('toast')[0]?.text), /another open session/);
  assert.equal(t.s().id, SID, 'it keeps its id');
  assert.equal(t.sessions.resolve(SID), SID);
  t.sessions.stop();
});

test('session: images over 20 MB together are refused with a reason, below the 32 MB frame', () => {
  const four = 'A'.repeat(Math.floor((4.5 * 1048576) / 3) * 4); // 4.5 MB of base64 data
  const five = Array.from({ length: 5 }, () => ({ mediaType: 'image/png', data: four }));
  assert.ok(MAX_TOTAL_IMAGE_BYTES * 4 / 3 < 32 * 1048576, 'the base64 frame stays under the socket cap');
  assert.equal(imageError(five.slice(0, 4)), null, '18 MB is fine');
  assert.match(String(imageError(five)), /23 MB together, over 20 MB/);
  const t = setup();
  const r = t.sessions.get(SID)!.send('look', five);
  assert.equal(r.ok, false);
  assert.equal(t.q.calls.length, 0);
});

test('model: one resolver for the header and the process', () => {
  assert.deepEqual(resolveModel({ model: 'opus', effort: 'high' }, { model: 'haiku', effort: 'low' }, 'sonnet'), { model: 'opus', effort: 'high' });
  assert.deepEqual(resolveModel({ model: 'default' }, { model: 'haiku', effort: 'low' }), { model: 'default', effort: null }, 'a choice wins whole');
  assert.deepEqual(resolveModel(null, { model: 'haiku', effort: 'low' }, 'sonnet'), { model: 'haiku', effort: 'low' });
  assert.deepEqual(resolveModel(undefined, { model: null, effort: null }, 'sonnet'), { model: 'sonnet', effort: null });
  assert.deepEqual(resolveModel(undefined, { model: null, effort: null }), { model: null, effort: null });
});

test('close: the session rules go, so a reopened session asks again (Q6)', async () => {
  const t = setup();
  t.store.state.rules[SID] = ['Read(//tmp/**)'];
  t.sessions.get(SID)!.send('hello');
  assert.deepEqual(t.q.calls[0].options.allowedTools, ['Read(//tmp/**)'], 'for this session');
  t.sessions.close(SID);
  assert.equal(SID in t.store.state.rules, false);
});

test('session: a retried request shows its attempt; an expired sign-in needs you and asks for a refresh; retries that ran out fail with the sentence', async () => {
  const signed: boolean[] = [];
  const t = setup({ onSignedOut: (sid, cwd, on) => { assert.equal(sid, SID); assert.ok(cwd.endsWith('scratch')); signed.push(on); } });
  t.s().send('one');
  const call = t.q.calls[0];
  emit(call, { type: 'system', subtype: 'init', session_id: SID });
  emit(call, { type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 3000, error_status: 503, error: 'server_error', session_id: SID, uuid: 'u1' });
  await tick();
  assert.deepEqual([t.last()?.state.status, t.last()?.state.word], ['retrying', 'Retrying, attempt 2 of 10']);
  emit(call, { type: 'system', subtype: 'api_retry', attempt: 4, max_retries: 10, retry_delay_ms: 3000, error_status: 403, error: 'unknown', session_id: SID, uuid: 'u2' });
  await tick();
  assert.deepEqual([t.last()?.state.status, t.last()?.state.word], ['signedout', 'Needs you, sign-in expired']);
  assert.deepEqual(signed, [true], 'creds.ts is told once');
  t.sessions.refreshing([SID], true);
  await tick();
  assert.deepEqual([t.last()?.state.status, t.last()?.state.word], ['refreshing', 'Refreshing credentials…']);
  t.sessions.refreshing([SID], false);
  t.sessions.refreshed([SID]);
  await tick();
  assert.deepEqual(signed, [true, false]);
  assert.equal(t.last()?.state.status, 'retrying', 'the CLI retries with the new credentials');
  emit(call, { type: 'system', subtype: 'api_retry', attempt: 10, max_retries: 10, retry_delay_ms: 3000, error_status: 503, error: 'server_error', session_id: SID, uuid: 'u3' });
  emit(call, { ...RESULT, is_error: true, result: 'API Error: 503 Service Unavailable' });
  await tick();
  assert.deepEqual([t.last()?.state.status, t.last()?.state.detail.error], ['failed', 'API Error: 503 Service Unavailable']);
  t.sessions.stop();
});

// Resumed after the credential refresh (R8.2, 2026-11-26): a turn whose credential retries ran out.
const CRED_RETRY = (n: number) => ({ type: 'system', subtype: 'api_retry', attempt: n, max_retries: 2, retry_delay_ms: 1000, error_status: null, error: 'cloud_credential_error', session_id: SID, uuid: `r${n}` });
const CRED_FAILED = { ...RESULT, is_error: true, result: 'Could not load credentials from any providers' };
const textsOf = (call: { inputs: { message: { content: unknown } }[] }) => call.inputs.map((m) => (typeof m.message.content === 'string' ? m.message.content : JSON.stringify(m.message.content)));
async function failOnCredentials(t: ReturnType<typeof setup>, call = t.q.calls.at(-1)!) {
  emit(call, { type: 'system', subtype: 'init', session_id: SID });
  emit(call, CRED_RETRY(1));
  emit(call, CRED_RETRY(2));
  emit(call, { type: 'assistant', error: 'cloud_credential_error', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Could not load credentials from any providers' }] }, session_id: SID, uuid: 'a1' });
  emit(call, CRED_FAILED);
  await tick();
}

test('session: a refresh that succeeds after the turn failed on the credentials resumes it once, with Synopia\'s fixed text', async () => {
  const t = setup();
  t.s().send('Draft the notes.');
  const call = t.q.calls[0];
  await failOnCredentials(t);
  assert.equal(t.last()?.state.status, 'signedout');
  t.sessions.refreshed([SID]);
  await tick();
  assert.deepEqual(textsOf(call), ['Draft the notes.', 'Continue: the model\'s credentials were refreshed.'], 'one resume, not your prompt again');
  assert.equal(t.last()?.state.status, 'busy', 'a new turn runs');
  t.sessions.refreshed([SID]);
  await tick();
  assert.equal(call.inputs.length, 2, 'once only');
  t.sessions.stop();
});

test('session: a refresh that ends while the turn still retries sends nothing; the next retry goes through', async () => {
  const t = setup();
  t.s().send('Draft the notes.');
  const call = t.q.calls[0];
  emit(call, { type: 'system', subtype: 'init', session_id: SID });
  emit(call, CRED_RETRY(1));
  await tick();
  assert.equal(t.last()?.state.status, 'signedout');
  t.sessions.refreshed([SID]);
  await tick();
  assert.equal(call.inputs.length, 1);
  assert.equal(t.last()?.state.status, 'retrying');
  t.sessions.stop();
});

test('session: the resumed turn failing on the credentials again doesn\'t resume again (no loop): needs you, sign-in expired', async () => {
  const t = setup();
  t.s().send('Draft the notes.');
  const call = t.q.calls[0];
  await failOnCredentials(t);
  t.sessions.refreshed([SID]);
  await tick();
  assert.equal(call.inputs.length, 2);
  await failOnCredentials(t);
  assert.equal(t.last()?.state.status, 'signedout');
  t.sessions.refreshed([SID]);
  await tick();
  assert.equal(call.inputs.length, 2, 'no second resume');
  assert.equal(t.last()?.state.status, 'failed');
  t.sessions.stop();
});

test('session: a message of yours since the failure means no resume', async () => {
  const t = setup();
  t.s().send('Draft the notes.');
  const call = t.q.calls[0];
  await failOnCredentials(t);
  t.s().send('Try again.');
  t.sessions.refreshed([SID]);
  await tick();
  assert.deepEqual(textsOf(call), ['Draft the notes.', 'Try again.']);
  t.sessions.stop();
});

test('session: two sessions of one folder whose last turns failed on the credentials each resume once', async () => {
  const t = setup({ open: [SID, OTHER] });
  t.sessions.get(SID)!.send('one');
  t.sessions.get(OTHER)!.send('two');
  const [a, b] = t.q.calls;
  await failOnCredentials(t, a);
  emit(b, { type: 'system', subtype: 'init', session_id: OTHER });
  emit(b, { ...CRED_RETRY(1), session_id: OTHER });
  emit(b, { ...CRED_FAILED });
  await tick();
  t.sessions.refreshed([SID, OTHER]);
  await tick();
  const resume = 'Continue: the model\'s credentials were refreshed.';
  assert.deepEqual([textsOf(a), textsOf(b)], [['one', resume], ['two', resume]]);
  t.sessions.refreshed([SID, OTHER]);
  await tick();
  assert.deepEqual([a.inputs.length, b.inputs.length], [2, 2]);
  t.sessions.stop();
});
