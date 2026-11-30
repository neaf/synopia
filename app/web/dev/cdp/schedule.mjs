// Scheduled tasks (R7.1, R8.2, 2026-11-30) on a made-up session the scripted SDK drives: the Stop hook lists two tasks
// (docs/Agent SDK.md, "Scheduled tasks"), so the panel's Main conversation tree has one still line each, with its clock,
// its prompt and its schedule in words, and the sidebar row mirrors them (name and clock only); the one-shot fires with
// no message of yours: the session works, the log shows the task's line (clock in the gutter, not your band), Claude's
// reply and "Worked for"; its line leaves the tree; with the weekday one scheduled and nothing running the session reads
// your turn, then "Waiting" once the scripted writer says the user waits (2026-11-30); the last one deleted leaves no
// line and no panel, and your turn.
// usage: node schedule.mjs make <claude-dir>   writes the fixture (run.sh does this first)
//        node schedule.mjs <url> <state-dir> <claude-dir>; writes schedule-*.png
import fs from 'node:fs';
import path from 'node:path';
import { records, writeScript, shot as shotTo } from './helpers.mjs';

const S = 'c5c5c5c5-0000-4000-8000-0000000000f1';
const CWD = '/tmp/synopia-schedule';
const { you, said } = records(CWD);
const WEEKDAYS = { id: 'a1b2c3d4', schedule: '0 9,14 * * 1-5', recurring: true, prompt: 'Look at the overnight build and say what broke.' };
const ONCE = { id: 'e5f6a7b8', schedule: '5 15 30 11 *', recurring: false, prompt: 'Push the release branch.' };

if (process.argv[2] === 'make') {
  const dir = path.join(process.argv[3], 'projects', '-tmp-synopia-schedule');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${S}.jsonl`), you(S, 's-u1', 0, 'Check the build every weekday morning and afternoon, and push the release branch at 15:05.')
    + said(S, 's-a1', 1, 'Scheduled both.'));
  // the process runs from the start; its last turn's Stop hook lists both tasks, then the one-shot fires as a
  // turn of its own (the CLI's records: an isMeta user record with turnOrigin "scheduled", perf/crons.mjs), and
  // that turn's Stop lists the weekday one alone; later it is deleted
  const steps = [
    { after: 1500, crons: [WEEKDAYS, ONCE] },
    { after: 4000, message: { type: 'system', subtype: 'session_state_changed', state: 'running' } },
    { message: { type: 'system', subtype: 'init', session_id: S } },
    { append: [{ type: 'user', isMeta: true, promptSource: 'system', turnOrigin: 'scheduled', message: { role: 'user', content: ONCE.prompt } }] },
    { after: 1500, append: [{ type: 'assistant', message: { id: 'msg-sched-reply', role: 'assistant', content: [{ type: 'text', text: 'Pushed the release branch.' }] } }] },
    { after: 1000, crons: [WEEKDAYS] },
    { message: { type: 'result', subtype: 'success', is_error: false, result: 'Pushed the release branch.', duration_ms: 2500, num_turns: 1 } },
    { message: { type: 'system', subtype: 'session_state_changed', state: 'idle' } },
    // deleted once the writer has answered (20 s after that turn's end) and the row read "Waiting"
    { after: 26000, crons: [] },
  ];
  // the writer says the user waits on the scheduled check (R8.2, 2026-11-30)
  writeScript(process.argv[3], 'schedule.mjs: made up', { [S]: { start: true, state: { status: 'idle', ago: 30000 }, steps } },
    { writer: { now: 'The weekday check looks at the build', waiting: true } });
  process.exit(0);
}

const { connect } = await import('./cdp.mjs');
const [url, stateDir] = process.argv.slice(2);
const c = await connect();
const { ev, check } = c;
const shot = (name) => shotTo(c, path.join(stateDir, name));
await c.load(`${url}#${S.slice(0, 8)}`, `__synopia.current() === '${S}' && !!__synopia.mounted()`);

const tree = () => ev(`[...document.querySelectorAll('.rail .now .kid .card.sched')].map(x => ({ n: x.querySelector('.n').textContent, m: x.querySelector('.m').textContent, d: x.querySelector('.d').textContent, clock: !!x.querySelector(':scope > .ind svg'), tag: x.tagName }))`);
const side = () => ev(`[...document.querySelectorAll('.row[data-id="${S}"] .r-agent.kc-cron')].map(x => ({ t: x.textContent.trim(), clock: !!x.querySelector('.ind svg') }))`);

check('the Stop hook\'s two tasks reach the page', await c.until(`(__synopia.cur().crons || []).length === 2`, 10000));
await c.until(`document.querySelectorAll('.rail .card.sched').length === 2`, 3000);
let t = await tree();
check('one still line per task in the Main conversation tree, with its clock', t.length === 2 && t.every((x) => x.clock && x.tag === 'DIV' && x.d === ''), JSON.stringify(t));
check('the weekday task: its prompt and its schedule in words', t[0]?.n === WEEKDAYS.prompt && /^scheduled, weekdays at 9.00(\s?AM)? and (14.00|2.00\s?PM)$/i.test(t[0]?.m ?? ''), JSON.stringify(t[0]));
check('the one-shot: once, on its date and time', /^scheduled, once on 30 \S+ at (15.05|3.05\s?PM)$/i.test(t[1]?.m ?? ''), JSON.stringify(t[1]));
check('the clock is still: no animation on it', await ev(`[...document.querySelectorAll('.rail .card.sched .ind')].every(i => i.getAnimations({ subtree: true }).length === 0)`));
check('"Nothing running in the background": a task is not work', await ev(`document.querySelector('.rail .main-row .m').textContent === 'Nothing running in the background'`));
let s = await side();
check('the sidebar row mirrors them: clock and prompt, no schedule, no timer', s.length === 2 && s.every((x) => x.clock) && s[0].t === WEEKDAYS.prompt && s[1].t === ONCE.prompt, JSON.stringify(s));
await shot('schedule-tree.png');

// the one-shot fires: a turn with no message of yours
const bands = await ev(`document.querySelectorAll('#log .prompt').length`);
check('the task\'s turn runs: the session works', await c.until(`__synopia.cur().state.status === 'busy' || __synopia.cur().state.status === 'thinking' || __synopia.cur().state.mark === 'work'`, 10000), JSON.stringify(await ev(`__synopia.cur().state`)));
check('its prompt shows as the task\'s line, not your band', await c.until(`!!document.querySelector('#log .ln.sched')`, 5000)
  && await ev(`document.querySelector('#log .ln.sched .name').textContent === 'Scheduled task' && document.querySelector('#log .ln.sched .md').textContent.trim() === ${JSON.stringify(ONCE.prompt)} && !!document.querySelector('#log .ln.sched > .g .ind svg')`)
  && await ev(`document.querySelectorAll('#log .prompt').length`) === bands);
check('Claude\'s reply, then "Worked for" once the turn ends', await c.until(`[...document.querySelectorAll('#log .doneln')].some(d => d.compareDocumentPosition(document.querySelector('#log .ln.sched')) & Node.DOCUMENT_POSITION_PRECEDING) && /Pushed the release branch/.test(document.getElementById('log').textContent)`, 10000));
check('back to idle after it', await c.until(`!__synopia.cur().state.mark || __synopia.cur().state.mark !== 'work'`, 5000));
await c.until(`document.querySelectorAll('.rail .card.sched').length === 1`, 5000);
t = await tree();
check('the one-shot that fired leaves the tree', t.length === 1 && t[0].n === WEEKDAYS.prompt, JSON.stringify(t));
await shot('schedule-fired.png');

// a scheduled job counts like background work for Waiting (R8.2, 2026-11-30, the user: "One simple PR that I still want
// to track to completion but forget about it when I can."): nothing runs, one job is scheduled
const word = () => ev(`(() => { const r = document.querySelector('.row[data-id="${S}"]'); return { row: r?.querySelector('.r-state')?.textContent.trim() ?? '', card: document.querySelector('.rail .main-row .w')?.textContent ?? '', still: !!r?.querySelector('.r-side') && r.querySelector('.r-side').getAnimations({ subtree: true }).length === 0 }; })()`);
let w = await word();
check('scheduled, before the writer answers: your turn', /^Your turn/.test(w.row), JSON.stringify(w));
check('scheduled, the writer says the user waits: the row and the Main conversation card read "Waiting", the mark still',
  await c.until(`document.querySelector('.row[data-id="${S}"] .r-state')?.textContent.trim() === 'Waiting'`, 40000)
  && (w = await word()).card === 'Waiting' && w.still, JSON.stringify(w));

// the last one deleted: no line, no panel, and with nothing scheduled your turn, whatever the writer says
check('the last one gone: no line in the tree or the sidebar, and no panel', await c.until(`!document.querySelector('.rail') && !document.querySelector('.row[data-id="${S}"] .r-agent.kc-cron')`, 20000));
w = await word();
check('nothing scheduled, nothing running: your turn', /^Your turn/.test(w.row), JSON.stringify(w));
c.print(); c.close();
