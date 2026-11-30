// The scripted check behind docs/Agent SDK.md "Scheduled tasks" (2026-11-30): what a session's process
// says about its scheduled tasks (the Stop hook's `session_crons`), and how a fired task's turn looks on
// the stream, in the hooks and in the transcript. One process: Claude makes a recurring task (every
// minute) and a one-shot (two minutes on); the check waits for both to fire, then asks Claude to delete
// the recurring one. Opt-in, outside check.sh: real haiku calls, about 4 minutes.
// usage: node app/backend/perf/crons.mjs <repo>. Prints shapes only (keys, types, counts, enum values);
// deletes its own session files after, under ~/.claude/projects/-private-tmp-synopia-croncheck.
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, realpathSync, readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const [, , wt] = process.argv;
const req = createRequire(path.join(wt, 'app/backend/package.json'));
const { query } = await import(req.resolve('@anthropic-ai/claude-agent-sdk'));
const D = '/tmp/synopia-croncheck';
mkdirSync(D, { recursive: true });
const RD = realpathSync(D);
const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const project = path.join(projects, RD.replace(/[^A-Za-z0-9]/g, '-'));

function queue() {
  const buf = []; let wake = null, done = false;
  return {
    push(m) { buf.push(m); wake?.(); wake = null; }, end() { done = true; wake?.(); wake = null; },
    async *[Symbol.asyncIterator]() { while (true) { while (buf.length) yield buf.shift(); if (done) return; await new Promise((r) => (wake = r)); } },
  };
}
const msg = (text) => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid: randomUUID() });
const t0 = Date.now();
const at = () => `${Math.round((Date.now() - t0) / 1000)}s`;
const log = (...a) => console.log(at(), ...a);

const once = new Date(Date.now() + 150_000);
const onceCron = `${once.getMinutes()} ${once.getHours()} ${once.getDate()} ${once.getMonth() + 1} *`;
const first = msg(`Use the CronCreate tool twice. First: cron "* * * * *", recurring true, prompt "Reply with just TICK.". Second: cron "${onceCron}", recurring false, prompt "Reply with just ONCE.". Then reply with just OK.`);

const shape = (c) => c && { keys: Object.keys(c).sort().join(','), id: typeof c.id, schedule: typeof c.schedule, recurring: c.recurring, prompt: typeof c.prompt };
const hooks = {
  Stop: [{ hooks: [async (input) => {
    log('hook Stop', JSON.stringify({ keys: Object.keys(input).sort().join(','), crons: Array.isArray(input.session_crons) ? input.session_crons.map(shape) : typeof input.session_crons, schedules: (input.session_crons ?? []).map((c) => c.schedule === '* * * * *' ? 'every-minute' : c.schedule === onceCron ? 'once' : 'other') }));
    return {};
  }] }],
  UserPromptSubmit: [{ hooks: [async (input) => {
    log('hook UserPromptSubmit', JSON.stringify({ source: input.source, prompt: /TICK/.test(input.prompt) ? 'tick' : /ONCE/.test(input.prompt) ? 'once' : 'other' }));
    return {};
  }] }],
};

const q = queue(); q.push(first);
const it = query({ prompt: q, options: { model: 'haiku', cwd: D, allowedTools: ['CronCreate', 'CronDelete', 'CronList'], hooks, env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' } } });
let sid = null, results = 0, sawOnce = false, deleted = false;
const timer = setTimeout(() => { log('timeout'); q.end(); try { it.close?.(); } catch {} }, 420_000);
try {
  for await (const m of it) {
    if (m.type === 'system' && m.subtype === 'init') { sid = m.session_id; log('init'); }
    else if (m.type === 'system' && m.subtype === 'session_state_changed') log('state', m.state);
    else if (m.type === 'system') log('system', m.subtype);
    else if (m.type === 'user') log('user', JSON.stringify({ keys: Object.keys(m).sort().join(','), origin: m.origin, replay: m.isReplay, content: typeof m.message?.content }));
    else if (m.type === 'assistant') log('assistant', m.message.content.map((b) => b.type === 'tool_use' ? `tool_use:${b.name}` : b.type === 'text' ? (/TICK|ONCE|OK/.exec(b.text)?.[0] ?? 'text') : b.type).join('+'));
    else if (m.type === 'result') {
      results++;
      log('result', JSON.stringify({ subtype: m.subtype, origin: m.origin, queued: m.queued_turn_count }));
      if (/ONCE/.test(m.result ?? '')) sawOnce = true;
      if (sawOnce && !deleted) { deleted = true; q.push(msg('Delete the recurring TICK task with CronDelete, then reply with just OK.')); }
      else if (deleted && /OK/.test(m.result ?? '')) setTimeout(() => q.end(), 3000);
    }
  }
} catch (e) { log('error', String(e?.message || e).slice(0, 200)); }
clearTimeout(timer);

// The transcript records of the fired prompts and the turn ends, as shapes.
if (sid) {
  const lines = readFileSync(path.join(project, `${sid}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const seen = new Map();
  for (const r of lines) {
    const s = JSON.stringify(r);
    const fired = /Reply with just (TICK|ONCE)\./.test(s) && !(r.type === 'assistant');
    const end = r.type === 'system';
    if (!fired && !end && !/Cron/.test(s)) continue;
    const c = r.message?.content ?? r.attachment?.prompt ?? r.content;
    const k = JSON.stringify({
      type: r.type, sub: r.subtype ?? r.attachment?.type ?? r.operation ?? null, keys: Object.keys(r).sort().join(','),
      attachmentKeys: r.attachment ? Object.keys(r.attachment).sort().join(',') : undefined,
      content: typeof c === 'string' ? (/^Reply with just/.test(c) ? 'string, the prompt' : `string, starts ${JSON.stringify(c.slice(0, 18))}`) : Array.isArray(c) ? `blocks ${c.map((b) => b.type === 'tool_use' ? `tool_use:${b.name}` : b.type).join('+')}` : typeof c,
      isMeta: r.isMeta, promptSource: r.promptSource, origin: r.origin ?? r.attachment?.origin, turnOrigin: r.turnOrigin, commandMode: r.attachment?.commandMode,
      toolUseResult: r.toolUseResult === undefined ? undefined : typeof r.toolUseResult === 'object' ? Object.keys(r.toolUseResult).sort().join(',') : typeof r.toolUseResult,
    });
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  for (const [k, n] of seen) console.log('record', n, k);
  for (const f of readdirSync(project)) if (f.startsWith(sid)) rmSync(path.join(project, f), { recursive: true, force: true });
}
rmSync(D, { recursive: true, force: true });
process.exit(0);
