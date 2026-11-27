// assess.ts: the rules assessment on the invented harness fixture and invented rule files, with a fake
// one-shot query (no model call). The quote checks, the cap, the hash rule (an unseen pair costs one call,
// a seen one none, a failed one is retried), the user-level skip, the folder's files, name clashes on an
// invented config tree, decisions and the decided lines in the append, the frame.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Assessor, MAX_CONFLICTS, SYSTEM_PROMPT, USER, buildPrompt, clashesOf, conflictKey, folderSources, parseReply, userSource,
} from '../src/assess.ts';
import type { HarnessFrame } from '../src/assess.ts';
import { DECIDED_HEADING, appendFor, load } from '../src/bundle.ts';
import type { Bundle } from '../src/bundle.ts';
import { normalize, openStore } from '../src/store.ts';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../src/sdk.ts';

const FIXTURE = new URL('./fixtures/harness', import.meta.url).pathname;
const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const OURS = 'Answer in one line.';
const THEIRS = 'Answer at length, with examples.';
const MINE = `# Mine\n\n- Use tabs.\n- ${THEIRS}\n`;

async function bundle(): Promise<Bundle> {
  const b = await load(FIXTURE, () => {});
  assert.ok(b);
  return b;
}

// A one-shot query: each call's options and prompt kept, the reply from `reply` (null: a failed result).
function fake(reply: (prompt: string) => string | null) {
  const calls: { options: Options; prompt: string }[] = [];
  const query = ((params: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: Options }) => ({
    async *[Symbol.asyncIterator]() {
      let prompt = '';
      for await (const m of params.prompt) { prompt = String(m.message.content); break; }
      calls.push({ options: params.options, prompt });
      const r = reply(prompt);
      yield (r === null ? { type: 'result', subtype: 'error_during_execution', is_error: true } : { type: 'result', subtype: 'success', is_error: false, result: r }) as unknown as SDKMessage;
    },
  })) as unknown as QueryFn;
  return { calls, sdk: { query } };
}

const reply = (conflicts: object[], overlaps: object[] = [], effects: string[] = []) => JSON.stringify({ conflicts, overlaps, effects });
const conflict = { topic: 'How long answers are', ours: OURS, theirs: THEIRS, why: 'One wants one line, the other length.', merged: 'Answer in one line unless asked for examples.' };

async function setup(o: { reply?: (p: string) => string | null; mine?: string | null } = {}) {
  const b = await bundle();
  const root = tmp('assess');
  const claude = path.join(root, 'claude'), home = path.join(root, 'home'), state = path.join(root, 'state');
  for (const d of [claude, home, state]) fs.mkdirSync(d, { recursive: true });
  if (o.mine !== null) fs.writeFileSync(path.join(claude, 'CLAUDE.md'), o.mine ?? MINE);
  const store = openStore(state, { minIntervalMs: 0 });
  const q = fake(o.reply ?? (() => reply([conflict])));
  const frames: HarnessFrame[] = [];
  const lines: string[] = [];
  const a = new Assessor({ store, bundle: b, claudeDir: claude, home, stateDir: state, sdk: q.sdk, broadcast: (f) => frames.push(f), rootOf: async (cwd) => cwd, log: (e, f = {}) => lines.push([e, ...Object.entries(f).map(([k, v]) => `${k}=${v}`)].join(' ')) });
  return { b, a, q, store, frames, lines, claude, home, state, root };
}

test('assess: verbatim quotes kept with their line, a misquote dropped and counted, at most 12 conflicts', async () => {
  const b = await bundle();
  const p = parseReply(`Here: ${reply([conflict, { ...conflict, theirs: 'Answer at length.' }], [{ ours: OURS, theirs: '- Use tabs.', both: 'to keep it short' }], ['One.'])}`, b.rules, MINE);
  assert.ok(p);
  assert.equal(p.conflicts.length, 1);
  assert.deepEqual({ ...p.conflicts[0], key: '' }, { ...conflict, key: '', line: 4 });
  assert.equal(p.conflicts[0].key, conflictKey(OURS, THEIRS));
  assert.deepEqual([p.offered, p.dropped], [3, 1], 'the misquoted conflict dropped, the overlap kept');
  assert.equal(p.overlaps[0].line, 3);
  assert.deepEqual(p.effects, ['One.']);
  assert.equal(parseReply('no json', b.rules, MINE), null);
  const many = Array.from({ length: 15 }, (_, i) => ({ ...conflict, theirs: `Rule ${i}.` }));
  const file = many.map((c) => `- ${c.theirs}`).join('\n');
  assert.equal(parseReply(reply(many), b.rules, file)?.conflicts.length, MAX_CONFLICTS);
});

test('assess: the prompt holds both files as data, and the call has no tools and no plugin', async () => {
  const t = await setup();
  t.a.start();
  await t.a.settled();
  assert.equal(t.q.calls.length, 1);
  const { options, prompt } = t.q.calls[0];
  assert.equal(options.systemPrompt, SYSTEM_PROMPT);
  assert.equal(options.model, 'sonnet', 'settings.assessModel');
  assert.deepEqual(options.tools, []);
  assert.equal(options.plugins, undefined);
  assert.equal(options.persistSession, false);
  assert.equal(prompt, buildPrompt(t.b.rules, userSource(t.claude, t.b)!));
  assert.match(prompt, /<synopia>\n# Invented working rules[\s\S]*<\/synopia>\n\n<theirs file="CLAUDE.md">\n# Mine/);
});

test('assess: an unseen pair costs one call, a seen one none; a changed file one more; a failure is retried at the next start', async () => {
  let fail = false;
  const t = await setup({ reply: () => (fail ? null : reply([conflict])) });
  t.a.start();
  await t.a.settled();
  t.a.start();
  await t.a.folderStarted(t.home);
  await t.a.settled();
  assert.equal(t.q.calls.length, 1, 'seen');
  assert.ok(t.store.state.harness.assessed[USER]);
  fs.appendFileSync(path.join(t.claude, 'CLAUDE.md'), '- Write in English.\n');
  fail = true;
  await t.a.folderStarted(t.home);
  await t.a.settled();
  assert.equal(t.q.calls.length, 2, 'the changed file');
  assert.ok(t.lines.some((l) => /^assess\.failed kind=user file=CLAUDE.md reason=call/.test(l)), t.lines.join('\n'));
  await t.a.folderStarted(t.home);
  await t.a.settled();
  assert.equal(t.q.calls.length, 2, 'a failed user file waits for the next daemon start');
  fail = false;
  t.a.start();
  await t.a.settled();
  assert.equal(t.q.calls.length, 3, 'retried at start');
  assert.ok(t.lines.some((l) => /^assess\.done kind=user file=CLAUDE.md conflicts=1 overlaps=0 effects=0 dropped=0/.test(l)), t.lines.join('\n'));
});

test('assess: a reply whose every quote is wrong fails as quotes, and nothing is stored', async () => {
  const t = await setup({ reply: () => reply([{ ...conflict, theirs: 'Not in the file.' }]) });
  t.a.start();
  await t.a.settled();
  assert.equal(t.store.state.harness.assessed[USER], undefined);
  await t.a.viewed(t.home);
  assert.deepEqual(t.a.frame(t.home).failed, [{ kind: 'user', name: 'CLAUDE.md', reason: 'quotes' }]);
});

test('assess: your CLAUDE.md is skipped when it holds the rules, or is missing', async () => {
  const b = await bundle();
  const t = await setup({ mine: `# Mine\n\n${b.rules}` });
  assert.equal(userSource(t.claude, b), null);
  t.a.start();
  await t.a.settled();
  assert.equal(t.q.calls.length, 0);
  fs.rmSync(path.join(t.claude, 'CLAUDE.md'));
  assert.equal(userSource(t.claude, b), null);
});

test('assess: a folder\'s CLAUDE.md, .claude/CLAUDE.md and AGENTS.md, then its git root\'s; none over 64 KB or in a protected folder', async () => {
  const root = tmp('repo'), home = tmp('home');
  const sub = path.join(root, 'app');
  fs.mkdirSync(path.join(sub, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(sub, 'AGENTS.md'), '- Only src/.\n');
  fs.writeFileSync(path.join(sub, '.claude', 'CLAUDE.md'), '- Local.\n');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '- Root.\n');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'x'.repeat(64 * 1024 + 1));
  const s = folderSources(sub, root, home);
  assert.deepEqual(s.map((x) => [x.kind, x.name]), [['folder', '.claude/CLAUDE.md'], ['folder', 'AGENTS.md'], ['root', 'CLAUDE.md']]);
  const docs = path.join(home, 'Documents', 'p');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'AGENTS.md'), '- Hidden.\n');
  assert.deepEqual(folderSources(docs, docs, home), [], 'a protected folder is not read');
  // home's .claude/CLAUDE.md is your CLAUDE.md: counted once, as the user file
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '- Mine.\n');
  assert.deepEqual(folderSources(home, home, home, [path.join(home, '.claude', 'CLAUDE.md')]), []);
});

test('assess: name clashes from the file system: your own copy clashes, a link into the bundle or the same text does not', async () => {
  const b = await bundle();
  const claude = tmp('claude'), cwd = tmp('cwd'), home = tmp('home');
  const skill = (base: string, name: string, text: string) => { fs.mkdirSync(path.join(base, 'skills', name), { recursive: true }); fs.writeFileSync(path.join(base, 'skills', name, 'SKILL.md'), text); };
  skill(claude, 'greet', '---\nname: greet\n---\nMy own greeting.\n');
  fs.mkdirSync(path.join(claude, 'skills'), { recursive: true });
  fs.symlinkSync(path.join(FIXTURE, 'skills', 'kit-common'), path.join(claude, 'skills', 'kit-common'));
  fs.mkdirSync(path.join(claude, 'agents'), { recursive: true });
  fs.copyFileSync(b.agentFiles.helper, path.join(claude, 'agents', 'helper.md'));
  skill(path.join(cwd, '.claude'), 'kit-common', 'Different.\n');
  fs.mkdirSync(path.join(cwd, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'helper.md'), 'Mine.\n');
  assert.deepEqual(clashesOf(b, claude, cwd, home), [
    { what: 'skill', name: 'greet', where: 'user' },
    { what: 'skill', name: 'kit-common', where: 'folder' },
    { what: 'agent', name: 'helper', where: 'folder' },
  ]);
});

test('assess: a decision is stored by both quotes, goes into the append, and lapses when its quote is gone', async () => {
  const t = await setup();
  t.a.start();
  await t.a.settled();
  await t.a.viewed(t.home);
  const f = t.a.frame(t.home);
  assert.equal(f.conflicts.length, 1);
  const c = f.conflicts[0];
  assert.deepEqual([c.kind, c.name, c.line, c.choice], ['user', 'CLAUDE.md', 4, null]);
  assert.deepEqual(t.a.decide(c.key, 'later'), { ok: false, error: 'Synopia couldn\'t read that choice.' });
  assert.deepEqual(t.a.decide(c.key, 'merged', '  '), { ok: false, error: 'The merged wording is empty.' });
  assert.deepEqual(t.a.decide('nope', 'mine'), { ok: false, error: 'That conflict isn\'t found any more.' });
  assert.deepEqual(t.a.decide(c.key, 'merged', 'Answer in two lines.'), { ok: true });
  assert.deepEqual(t.frames.at(-1)?.conflicts.map((x) => [x.choice, x.text]), [['merged', 'Answer in two lines.']], 'every page told');
  const d = t.store.state.harness.decisions[c.key];
  assert.deepEqual({ ...d, at: 0 }, { choice: 'merged', text: 'Answer in two lines.', ours: OURS, theirs: THEIRS, scope: USER, at: 0 });
  const lines = t.a.decidedLines('/anywhere');
  assert.deepEqual(lines, [`In place of the rule "${OURS}" and the user's \`~/.claude/CLAUDE.md\`'s "${THEIRS}", follow: "Answer in two lines."`]);
  const ap = appendFor(t.b, t.claude, lines);
  assert.equal(ap.decisions, 1);
  assert.ok(ap.text.endsWith(`${DECIDED_HEADING}\n- ${lines[0]}`), ap.text);
  t.a.decide(c.key, 'synopia');
  assert.match(t.a.decidedLines('/x')[0], /^Where the user's `~\/.claude\/CLAUDE.md` says "Answer at length, with examples.", follow this rule instead: "Answer in one line."$/);
  t.a.decide(c.key, 'mine');
  assert.match(t.a.decidedLines('/x')[0], /^Where these rules say "Answer in one line.", follow the user's/);
  fs.writeFileSync(path.join(t.claude, 'CLAUDE.md'), '# Mine\n\n- Use tabs.\n');
  assert.deepEqual(t.a.decidedLines('/x'), [], 'its quote is gone');
});

test('assess: a folder\'s decision holds only in that folder and under it', async () => {
  const t = await setup({ mine: null });
  const repo = path.join(t.root, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), `- ${THEIRS}\n`);
  await t.a.folderStarted(repo);
  await t.a.settled();
  const f = t.a.frame(repo);
  assert.deepEqual(f.conflicts.map((c) => [c.kind, c.name, c.line]), [['folder', 'AGENTS.md', 1]]);
  assert.deepEqual(f.files.map((x) => [x.kind, x.name]), [['folder', 'AGENTS.md']]);
  t.a.decide(f.conflicts[0].key, 'synopia');
  assert.equal(t.a.decidedLines(repo).length, 1);
  assert.match(t.a.decidedLines(path.join(repo, 'src'))[0], /the project's `..\/AGENTS.md`/);
  assert.deepEqual(t.a.decidedLines(path.join(t.root, 'other')), []);
});

test('assess: the frame says what is being compared while the call runs', async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const t = await setup();
  const slow = t.q.sdk.query;
  (t.a as unknown as { o: { sdk: { query: QueryFn } } }).o.sdk = { query: ((p: Parameters<QueryFn>[0]) => ({ async *[Symbol.asyncIterator]() { await gate; yield* slow(p); } })) as unknown as QueryFn };
  await t.a.viewed(t.home);
  t.a.start();
  assert.deepEqual(t.frames.at(-1)?.comparing, [{ kind: 'user', name: 'CLAUDE.md' }]);
  release();
  await t.a.settled();
  assert.deepEqual(t.frames.at(-1)?.comparing, []);
  assert.equal(t.frames.at(-1)?.conflicts.length, 1);
});

test('store: the harness section and assessModel load, a wrong entry dropped', () => {
  const s = normalize({
    settings: { writerModel: 'haiku', assessModel: 'haiku' },
    harness: {
      assessed: { user: { rules: 'r', file: 'f', at: 1, conflicts: [{ key: 'k', topic: 't', ours: 'o', theirs: 'm', line: 2, why: 'w', merged: 'x' }, { key: 'bad' }], overlaps: [], effects: ['e', 3] }, bad: { rules: 1 } },
      decisions: { k: { choice: 'mine', ours: 'o', theirs: 'm', scope: 'user', at: 1 }, m: { choice: 'merged', ours: 'o', theirs: 'm', scope: 'user', at: 1 }, x: { choice: 'later', ours: 'o', theirs: 'm', scope: 'user', at: 1 } },
    },
  });
  assert.equal(s.settings.assessModel, 'haiku');
  assert.deepEqual(Object.keys(s.harness.assessed), ['user']);
  assert.equal(s.harness.assessed.user.conflicts.length, 1);
  assert.deepEqual(s.harness.assessed.user.effects, ['e']);
  assert.deepEqual(Object.keys(s.harness.decisions), ['k'], 'a merged choice needs its text; an unknown choice is dropped');
  assert.equal(normalize({}).settings.assessModel, 'sonnet');
  assert.deepEqual(normalize({}).harness, { assessed: {}, decisions: {} });
});
