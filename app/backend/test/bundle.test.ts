// bundle.ts: the bundled agent-harness plugin read from an invented fixture (two skills, one
// `user-invocable: false`, one agent, short rules), a missing or broken one as null with one log
// line, and a real daemon started with --harness logging the bundle's counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DECIDED_HEADING, appendFor, holdsRules, load, nameLine } from '../src/bundle.ts';
import { scripted, startDaemon, tmp, waitFor } from './daemon-harness.ts';

const FIXTURE = new URL('./fixtures/harness', import.meta.url).pathname;

function recorder() {
  const lines: string[] = [];
  return { lines, log: (event: string, fields: Record<string, unknown> = {}) => lines.push([event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' ')) };
}

function copy(): string {
  const dir = join(tmp('harness'), 'harness');
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

test('bundle: skill folders, plugin.json agents, the rules and their hash', async () => {
  const r = recorder();
  const b = await load(FIXTURE, r.log);
  assert.ok(b);
  assert.equal(b.dir, FIXTURE);
  assert.deepEqual(b.skills, ['greet', 'kit-common'], 'a user-invocable: false skill counts too');
  assert.deepEqual(b.agents, ['helper']);
  const rules = readFileSync(join(FIXTURE, 'instructions/global.md'), 'utf8');
  assert.equal(b.rules, rules);
  assert.equal(b.rulesHash, createHash('sha256').update(rules).digest('hex'));
  assert.deepEqual(r.lines, [`harness.loaded skills=2 agents=1 rules=${b.rulesHash.slice(0, 12)}`]);
});

test('bundle: a folder without SKILL.md is not a skill', async () => {
  const dir = copy();
  rmSync(join(dir, 'skills/greet/SKILL.md'));
  const b = await load(dir, recorder().log);
  assert.deepEqual(b?.skills, ['kit-common']);
});

test('bundle: missing or broken gives null and one harness.missing line, never a throw', async () => {
  const cases: Array<[string, (dir: string) => void, string]> = [
    ['no folder', (dir) => rmSync(dir, { recursive: true }), 'no .claude-plugin/plugin.json'],
    ['no manifest', (dir) => rmSync(join(dir, '.claude-plugin'), { recursive: true }), 'no .claude-plugin/plugin.json'],
    ['bad manifest', (dir) => writeFileSync(join(dir, '.claude-plugin/plugin.json'), '{'), 'plugin.json is not JSON'],
    ['bad agents', (dir) => writeFileSync(join(dir, '.claude-plugin/plugin.json'), '{"name":"harness","agents":"x"}'), 'plugin.json agents is not a list of paths'],
    ['agents not rendered', (dir) => rmSync(join(dir, 'build'), { recursive: true }), 'an agent plugin.json names is missing'],
    ['no skills', (dir) => rmSync(join(dir, 'skills'), { recursive: true }), 'no skills folder'],
    ['no rules', (dir) => rmSync(join(dir, 'instructions'), { recursive: true }), 'no instructions/global.md'],
  ];
  for (const [name, breakIt, reason] of cases) {
    const dir = copy();
    breakIt(dir);
    const r = recorder();
    assert.equal(await load(dir, r.log), null, name);
    assert.deepEqual(r.lines, [`harness.missing reason=${reason}`], name);
  }
});

test('bundle: a plugin.json without a usable name gives null', async () => {
  const dir = copy();
  writeFileSync(join(dir, '.claude-plugin/plugin.json'), '{"agents":["./build/agents/helper.md"]}');
  const r = recorder();
  assert.equal(await load(dir, r.log), null);
  assert.deepEqual(r.lines, ['harness.missing reason=plugin.json has no name']);
});

test('bundle: the append is the name line, then the rules unless your CLAUDE.md holds them whole (FR-HAR-04)', async () => {
  const b = await load(FIXTURE, recorder().log);
  assert.ok(b);
  assert.equal(b.name, 'harness');
  const line = nameLine(b);
  assert.equal(line, 'Skills and agents these rules name are the `harness` plugin\'s: `<name>` is `harness:<name>`.');
  const claude = tmp('claude');
  const mine = (text: string | null) => { const f = join(claude, 'CLAUDE.md'); if (text === null) rmSync(f, { force: true }); else writeFileSync(f, text); };
  const given = (text: string | null) => { mine(text); return appendFor(b, claude); };
  assert.deepEqual(given(null), { text: `${line}\n\n${b.rules.trimEnd()}`, rules: true, decisions: 0 }, 'no CLAUDE.md');
  assert.equal(given(b.rules).rules, false, 'equal to global.md');
  assert.equal(given(b.rules).text, line, 'the name line alone');
  assert.equal(given(`# Mine\n\n- My own line.\n\n${b.rules}\n- Another of mine.\n`).rules, false, 'holding it, with lines of your own');
  assert.equal(given(b.rules.replace(/\n/g, '  \r\n')).rules, false, 'CRLF line ends and trailing spaces aside');
  assert.equal(given('# Mine\n\n- Answer in one line.\n').rules, true, 'without it');
  assert.equal(given(b.rules.replace('Answer in one line.', 'Answer at length.')).rules, true, 'a changed rule is not the rules');
  assert.equal(holdsRules('anything', '\n\n'), false, 'empty rules are never held');
  // the decided lines go in with or without the rules (2026-12-01)
  const decided = ['Where the user\'s `~/.claude/CLAUDE.md` says "Answer at length.", follow this rule instead: "Answer in one line."'];
  mine(`# Mine\n\n${b.rules}`);
  assert.deepEqual(appendFor(b, claude, decided), { text: `${line}\n\n${DECIDED_HEADING}\n- ${decided[0]}`, rules: false, decisions: 1 }, 'CLAUDE.md holds the rules');
  mine(null);
  assert.deepEqual(appendFor(b, claude, decided), { text: `${line}\n\n${b.rules.trimEnd()}\n\n${DECIDED_HEADING}\n- ${decided[0]}`, rules: true, decisions: 1 }, 'with the rules');
});

test('a daemon started with --harness logs the bundle\'s counts; a missing one still starts', async () => {
  const d = await startDaemon([...scripted(), '--harness', FIXTURE]);
  try {
    await waitFor(() => /harness\.loaded skills=2 agents=1 /.test(d.log()), 15_000, 'harness.loaded');
  } finally {
    await d.stop();
  }
  const gone = await startDaemon([...scripted(), '--harness', join(tmp('harness'), 'none')]);
  try {
    await waitFor(() => /harness\.missing reason=/.test(gone.log()), 15_000, 'harness.missing');
  } finally {
    await gone.stop();
  }
});
