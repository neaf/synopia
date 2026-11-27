// The bundled agent-harness (requirements R3.17, FR-HAR-01 to -04): the one reader of the plugin
// folder `--harness` names, a copy app/build.sh put into the app or your live checkout. It gives what
// the sessions need from it: the plugin's name, the skill and agent names (sdk.ts hides their bare
// copies), the working rules with their hash, and the text appended to a session's system prompt
// (appendFor). The plugin format is the SDK's; its quirks are in docs/Agent SDK.md, "Plugins and an
// appended system prompt". A missing or unreadable bundle is null and one `harness.missing` line,
// never a crash: sessions then run with no plugin, as dev.sh and the page checks do (the menu check
// passes the test fixture).
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import type { Log } from './log.ts';

export type Bundle = {
  dir: string;
  name: string; // plugin.json `name`: its skills run as `/<name>:<skill>`, its agents spawn as `<name>:<agent>`
  skills: string[]; // the `skills/<name>/SKILL.md` folders, sorted; `user-invocable: false` ones included
  agents: string[]; // the names of the files plugin.json `agents` lists, sorted
  agentFiles: Record<string, string>; // each agent's file, absolute (assess.ts compares your own copy with it)
  rules: string; // instructions/global.md
  rulesHash: string; // sha256 hex of `rules`
};

const MANIFEST = join('.claude-plugin', 'plugin.json');
const RULES = join('instructions', 'global.md');
const PLUGIN_NAME = /^[\w.-]+$/;

class Missing extends Error {}

async function text(dir: string, file: string, what: string): Promise<string> {
  try {
    return await readFile(join(dir, file), 'utf8');
  } catch {
    throw new Missing(what);
  }
}

async function skillsOf(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(dir, 'skills'), { withFileTypes: true });
  } catch {
    throw new Missing('no skills folder');
  }
  const names: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      await readFile(join(dir, 'skills', e.name, 'SKILL.md'));
      names.push(e.name);
    } catch {
      // a folder without SKILL.md is not a skill
    }
  }
  return names.sort();
}

// plugin.json `agents`: paths relative to the plugin root, the files install.py --plugin renders
// into build/agents/. Each must be readable, or the render did not run.
function manifestOf(manifest: string): { name?: unknown; agents?: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    throw new Missing('plugin.json is not JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw new Missing('plugin.json is not JSON');
  return parsed as { name?: unknown; agents?: unknown };
}

async function agentsOf(dir: string, parsed: { agents?: unknown }): Promise<Record<string, string>> {
  const list = parsed.agents ?? [];
  if (!Array.isArray(list) || !list.every((p) => typeof p === 'string')) throw new Missing('plugin.json agents is not a list of paths');
  const files: Record<string, string> = {};
  for (const p of list as string[]) {
    await text(dir, p, 'an agent plugin.json names is missing');
    files[basename(p, '.md')] = join(dir, p);
  }
  return files;
}

export async function load(dir: string, log: Log): Promise<Bundle | null> {
  try {
    const manifest = manifestOf(await text(dir, MANIFEST, 'no .claude-plugin/plugin.json'));
    const name = manifest.name;
    if (typeof name !== 'string' || !PLUGIN_NAME.test(name)) throw new Missing('plugin.json has no name');
    const agentFiles = await agentsOf(dir, manifest);
    const agents = Object.keys(agentFiles).sort();
    const skills = await skillsOf(dir);
    const rules = await text(dir, RULES, 'no instructions/global.md');
    const rulesHash = createHash('sha256').update(rules).digest('hex');
    log('harness.loaded', { skills: skills.length, agents: agents.length, rules: rulesHash.slice(0, 12) });
    return { dir, name, skills, agents, agentFiles, rules, rulesHash };
  } catch (e) {
    log('harness.missing', { reason: e instanceof Missing ? e.message : 'unreadable' });
    return null;
  }
}

// ---------- the append (FR-HAR-04) ----------

// What a session's process appends to Claude Code's prompt, and which parts it used (session.ts logs
// them, never the text). `rules` false: `<claude dir>/CLAUDE.md` already holds them.
export type Append = { text: string; rules: boolean; decisions: number };

// The rules name skills and agents by their bare names ("follow the `handoff` skill"), which a
// Synopia session hides (sdk.ts): this line points the model at the plugin's names. It goes in even
// when the rules themselves are skipped.
export function nameLine(b: Bundle): string {
  return `Skills and agents these rules name are the \`${b.name}\` plugin's: \`<name>\` is \`${b.name}:<name>\`.`;
}

// Line ends and trailing spaces aside, and the blank lines around the rules.
function plain(s: string): string {
  return s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
}

// Whether a CLAUDE.md holds the rules whole (an install.py install, perhaps with lines of your own).
export function holdsRules(claudeMd: string, rules: string): boolean {
  const r = plain(rules);
  return r !== '' && plain(claudeMd).includes(r);
}

// Built at each process start, so a CLAUDE.md edited meanwhile counts: the name line, then the
// rules unless `<claude dir>/CLAUDE.md` holds them. `claudeDir` is --claude-dir, so a check never
// reads your own. `decided`: the lines of the conflicts you decided for this folder (assess.ts
// decidedLines), after the rules under their own heading; none when the rules are skipped.
export const DECIDED_HEADING = 'Decided for Synopia sessions, where these rules and the user\'s own files disagree:';
export function appendFor(b: Bundle, claudeDir: string, decided: string[] = []): Append {
  let mine = '';
  try {
    mine = readFileSync(join(claudeDir, 'CLAUDE.md'), 'utf8');
  } catch {
    // no CLAUDE.md of yours: the rules go in
  }
  const rules = !holdsRules(mine, b.rules);
  if (!rules) return { text: nameLine(b), rules, decisions: 0 };
  const tail = decided.length ? `\n\n${DECIDED_HEADING}\n${decided.map((l) => `- ${l}`).join('\n')}` : '';
  return { text: `${nameLine(b)}\n\n${b.rules.trimEnd()}${tail}`, rules, decisions: decided.length };
}
