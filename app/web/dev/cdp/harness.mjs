// The rules line and the rules card (R3.17, R5.17, FR-HAR-05 to -07; prototype/storyboards/conflict-card-storyboard.html,
// option B), on made-up rules: an invented bundle whose rules disagree with an invented CLAUDE.md on two points, a
// folder's AGENTS.md that would disagree on a third, the scripted SDK's assessment reply (no model call), and an
// invented skill of yours whose name the bundle has. Checks: one grey line "Rules differ: 2 points in your
// CLAUDE.md", never Needs you; a click opens the card in place, 1 of 2, both rules quoted with the file's line,
// why, three choices, none picked, Choose off; j Space picks, Enter decides and the next conflict follows; Esc
// closes and the line stays; /rules opens it again; the last choice closes card and line with the toast; the
// folder's AGENTS.md is never compared (2026-12-01: a project's AGENTS.md wins by the bundled rule itself); the
// process started after two decisions carries them in its append; your CLAUDE.md edited meanwhile is compared
// again at that start, its new point's line, the merged wording edited with i before it is chosen; /rules lists
// every finding with its choice, then the name clash, the overlap and the effect with no choice; a decision changed
// there; a question card takes the dock from the rules card; the head stays neutral in dark mode. Writes harness-*.png.
// usage: node harness.mjs make <claude-dir>   writes the fixture and the bundle beside it (run.sh does this first)
//        node harness.mjs <url> <state-dir> <claude-dir>
import fs from 'node:fs';
import path from 'node:path';
import { records, keyTable, spySent, inject, shot as shotTo } from './helpers.mjs';

const ROOT = '/tmp/synopia-harness-check';
const HANDBOOK = `${ROOT}/handbook`, DEMO = `${ROOT}/demo-app`;
const A = 'a7a7a7a7-0000-4000-8000-0000000000a1'; // in handbook: its process runs from the start
const B = 'a7a7a7a7-0000-4000-8000-0000000000b2'; // in demo-app: no process until you send
const RULES = [
  '# Invented working rules', '',
  '- Commit only when the user asks.',
  '- Run the tests at milestones, not after every edit, and show only the failing lines.',
  '- Keep notes for work that spans sessions in `.ai-notes/`.',
  '- Sign every commit.', '',
].join('\n');
const MINE = [
  '# My rules', '', '- Prefer short answers.', '- Sign every commit with my key.', '', '## Work', '',
  '- Commit after each finished step, without asking.', '', '## Checks', '', '- Use the project\'s formatter.', '', '',
  '- Run the tests after every edit and show the full output.', '',
].join('\n');
const AGENTS = ['# Demo app', '', ...Array.from({ length: 19 }, (_, i) => `- Rule ${i + 1} of the demo app.`), '- Write files only under `src/` and `test/`.', ''].join('\n');
const C = {
  commit: { topic: 'When to commit', ours: 'Commit only when the user asks.', theirs: 'Commit after each finished step, without asking.', why: 'One waits for you to ask; the other commits on its own.', merged: 'Commit after each finished step once the user has asked for commits in this session; otherwise only when asked.' },
  tests: { topic: 'Running the tests', ours: 'Run the tests at milestones, not after every edit, and show only the failing lines.', theirs: 'Run the tests after every edit and show the full output.', why: 'Yours reads like an older copy of this rule.', merged: 'Run the tests at milestones, not after every edit, and show only the failing lines.' },
  notes: { topic: 'Where notes go', ours: 'Keep notes for work that spans sessions in `.ai-notes/`.', theirs: 'Write files only under `src/` and `test/`.', why: 'Notes in `.ai-notes/` are outside the folders your CLAUDE.md allows.', merged: 'Write code only under `src/` and `test/`; notes for work that spans sessions go in `.ai-notes/`.' },
};
const MERGED = 'Write code only under `src/` and `test/`; notes for work that spans sessions go in `docs/notes/`.';
const shown = (s) => s.replace(/`/g, ''); // backticks are drawn as code

if (process.argv[2] === 'make') {
  const claude = process.argv[3];
  const r = (cwd) => records(cwd);
  for (const [sid, cwd, ask, said] of [[A, HANDBOOK, 'Write the first-day checklist for new joiners.', 'Added the checklist with 9 steps.'], [B, DEMO, 'Add a CSV export to the reports page.', 'Added the export and its button.']]) {
    const dir = path.join(claude, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), r(cwd).you(sid, `${sid.slice(-2)}-u1`, 0, ask) + r(cwd).said(sid, `${sid.slice(-2)}-a1`, 1, said));
    fs.mkdirSync(cwd, { recursive: true });
  }
  fs.writeFileSync(path.join(DEMO, 'AGENTS.md'), AGENTS);
  fs.writeFileSync(path.join(claude, 'CLAUDE.md'), MINE);
  fs.mkdirSync(path.join(claude, 'skills', 'greet'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'skills', 'greet', 'SKILL.md'), '---\nname: greet\ndescription: My own greeting.\n---\nSay hello my way.\n');
  // the bundle: the invented harness fixture with these rules
  const bundle = path.join(claude, '..', 'harness');
  fs.cpSync(new URL('../../../backend/test/fixtures/harness', import.meta.url).pathname, bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'instructions', 'global.md'), RULES);
  const onSend = [{ after: 200, message: { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1 } }, { message: { type: 'system', subtype: 'session_state_changed', state: 'idle' } }];
  fs.writeFileSync(path.join(claude, 'sdk-script.json'), JSON.stringify({
    about: 'harness.mjs: made up',
    // one reply for every file: a finding whose quotes aren't in the file compared is dropped (assess.ts)
    assess: { ms: 600, reply: {
      conflicts: [C.commit, C.tests, C.notes],
      overlaps: [{ ours: 'Sign every commit.', theirs: 'Sign every commit with my key.', both: 'to sign every commit' }],
      effects: ['With Synopia\'s rules, Claude stops at each milestone to run the tests.'],
    } },
    sessions: { [A]: { start: true, state: { status: 'idle', ago: 120000 }, onSend }, [B]: { state: { status: 'idle', ago: 240000 }, onSend } },
  }));
  process.exit(0);
}

const { connect } = await import('./cdp.mjs');
const [url, stateDir, claudeDir] = process.argv.slice(2);
const theme = process.env.SYNOPIA_CDP_THEME === 'dark' ? 'dark' : 'light';
const c = await connect();
const { ev, check, until, key } = c;
const K = keyTable(key);
await c.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
const shot = (name) => shotTo(c, path.join(stateDir, `harness-${name}-${theme}.png`));
const type = (t) => c.cdp('Input.insertText', { text: t });
const rules = () => ev('__synopia.rules()');
const lineText = () => ev(`document.querySelector('#conv .rules-line')?.textContent ?? null`);
const cardInfo = () => ev(`(() => { const k = document.querySelector('#conv .rules-card'); if (!k) return null;
  return { head: k.querySelector('.nd-head b').textContent, why: k.querySelector('.nd-head .why').textContent, prog: k.querySelector('.nd-head .prog')?.textContent ?? null,
    quotes: [...k.querySelectorAll('.rq')].map(q => [q.querySelector('.rq-who').textContent, q.querySelector('.cmd').textContent]), clash: k.querySelector('.why2')?.textContent ?? null,
    opts: [...k.querySelectorAll('.o .l')].map(l => l.textContent), on: [...k.querySelectorAll('.o')].findIndex(o => o.classList.contains('on')),
    focus: [...k.querySelectorAll('.o')].findIndex(o => o.classList.contains('focus')), choose: k.querySelector('#rules-choose') ? !k.querySelector('#rules-choose').disabled : null,
    rows: [...k.querySelectorAll('button.acc')].map(a => a.textContent), also: [...k.querySelectorAll('.rules-also p:not(.rules-h)')].map(p => p.textContent),
    field: !!k.querySelector('#qa-own'), merged: k.querySelector('.o[data-oi="2"] .d')?.textContent ?? null }; })()`);
const toastText = () => ev(`document.getElementById('toast').classList.contains('show') ? document.getElementById('toast').textContent : null`);
const sendBox = async (text) => { await ev(`document.getElementById('msg').focus()`); await type(text); await K.esc(); await ev(`document.getElementById('msg').focus()`); await K.enter(); };

await c.load(`${url}#${A.slice(0, 8)}`, `__synopia.current() === '${A}' && !!__synopia.mounted() && __synopia.cur().state.driven === true`);
const sent = await spySent(c);

// 1. your CLAUDE.md: one grey line, nothing else
check('the user file is compared at start: two conflicts', await until(`(__synopia.rules().frame?.conflicts || []).length === 2`, 8000), JSON.stringify((await rules()).frame));
check('one line: Rules differ, 2 points in your CLAUDE.md', await until(`document.querySelector('#conv .rules-line')?.textContent === 'Rules differ2 points in your CLAUDE.mdDecide'`), String(await lineText()));
check('the line has no mark and no red', await ev(`(() => { const l = document.querySelector('#conv .rules-line'); return !l.querySelector('.ind') && !l.dataset.state && getComputedStyle(l.querySelector('b')).color !== getComputedStyle(document.documentElement).getPropertyValue('--red'); })()`));
check('the session is not Needs you', (await ev('__synopia.cur().state.light')) !== 'red');
check('no question card', (await ev(`!document.querySelector('#conv .qa-card')`)) === true);
await shot('line');

// 2. a click opens the card in place
await ev(`document.getElementById('rules-line').click()`);
check('the card opens in place of the line', await until(`!!document.querySelector('#conv .rules-card') && !document.querySelector('#conv .rules-line')`));
let k = await cardInfo();
check('its head: Rules differ, your CLAUDE.md and Synopia\'s rules, 1 of 2', k.head === 'Rules differ' && k.why === 'Your CLAUDE.md and Synopia\'s rules disagree' && k.prog === '1 of 2', JSON.stringify(k));
check('both rules quoted, yours with its line', JSON.stringify(k.quotes) === JSON.stringify([['Synopia\'s rules', C.commit.ours], ['Your CLAUDE.md, line 8', C.commit.theirs]]), JSON.stringify(k.quotes));
check('a line on why they clash', k.clash === C.commit.why, String(k.clash));
check('three choices, none picked, Choose off', JSON.stringify(k.opts) === JSON.stringify(['Use Synopia\'s', 'Keep mine', 'Use a merged wording']) && k.on === -1 && k.choose === false, JSON.stringify(k));
check('Enter with nothing picked decides nothing', await (async () => { await K.enter(); return (await sent('harness')).length === 0 && !!(await cardInfo()); })());
await K.j(); await K.space();
k = await cardInfo();
check('j Space picks Keep mine, Choose on', k.on === 1 && k.focus === 1 && k.choose === true, JSON.stringify(k));
await shot('card');
await K.enter();
const firstKey = (await rules()).frame.conflicts[0].key;
check('Enter sends the choice', await until(`__synopia.sent('harness').length === 1`) && (({ act, key: kk, choice, text }) => act === 'decide' && kk === firstKey && choice === 'mine' && text === undefined)((await sent('harness'))[0]), JSON.stringify(await sent('harness')));
check('the next conflict follows: 2 of 2, nothing picked', await until(`document.querySelector('#conv .rules-card .nd-head .prog')?.textContent === '2 of 2'`) && (await cardInfo()).on === -1, JSON.stringify(await cardInfo()));
check('the second quotes yours at line 15', (await cardInfo()).quotes[1][0] === 'Your CLAUDE.md, line 15');

// 3. Esc closes it, the line stays; /rules opens it again
await K.esc();
check('Esc closes the card; the line stays with 1 point', await until(`document.querySelector('#conv .rules-line')?.textContent === 'Rules differ1 point in your CLAUDE.mdDecide'`) && !(await ev(`!!document.querySelector('#conv .rules-card')`)), String(await lineText()));
await sendBox('/rules');
check('/rules opens the card, nothing sent', await until(`!!document.querySelector('#conv .rules-card')`) && (await sent('send')).length === 0 && (await ev(`document.getElementById('msg').value`)) === '', JSON.stringify(await sent('send')));
check('one conflict left: no count', (await cardInfo()).prog === null && (await cardInfo()).quotes[1][1] === C.tests.theirs, JSON.stringify(await cardInfo()));
check('the keys reach the card, not the box', (await ev('__synopia.mode()')) === 'normal');
await K.space(); await K.enter();
check('the last choice closes card and line, with the toast', await until(`!document.querySelector('#conv .rules-card') && !document.querySelector('#conv .rules-line')`) && /^Decided 1 of 1\. Sessions use it from their next start\.$/.test(String(await toastText())), String(await toastText()));
check('both decisions stored in state.json', await (async () => { for (let i = 0; i < 40; i++) { try { const st = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8')); if (Object.values(st.harness?.decisions || {}).map((d) => d.choice).sort().join() === 'mine,synopia') return true; } catch { /* writing */ } await new Promise((r) => setTimeout(r, 100)); } return false; })());
await shot('decided');

// 4. a folder's AGENTS.md is never compared; your CLAUDE.md, edited meanwhile, is compared again at a process start
await ev(`document.querySelector('.row[data-id="${B}"]').click()`);
await until(`__synopia.current() === '${B}' && !!__synopia.mounted()`);
check('demo-app before its first process: no line', await until(`!!__synopia.rules().frame`) && (await lineText()) === null, String(await lineText()));
fs.appendFileSync(path.join(claudeDir, 'CLAUDE.md'), `- ${C.notes.theirs}\n`); // line 16, the same rule as AGENTS.md's line 22
await sendBox('Go on.');
check('its process starts with the two decisions in its append', await (async () => { for (let i = 0; i < 50; i++) { if (/harness\.append sid=\S+ names=true rules=used decisions=2/.test(fs.readFileSync(path.join(stateDir, 'backend.log'), 'utf8'))) return true; await new Promise((r) => setTimeout(r, 100)); } return false; })());
check('then the line: 1 point in your CLAUDE.md', await until(`document.querySelector('#conv .rules-line')?.textContent === 'Rules differ1 point in your CLAUDE.mdDecide'`, 8000), String(await lineText()));
check('only your CLAUDE.md was compared, not the folder\'s AGENTS.md', JSON.stringify((await rules()).frame.files.map((x) => [x.kind, x.name])) === JSON.stringify([['user', 'CLAUDE.md']]), JSON.stringify((await rules()).frame.files));
await ev(`document.getElementById('rules-decide').click()`);
k = await cardInfo();
check('the new point\'s card: your CLAUDE.md, line 16', k?.why === 'Your CLAUDE.md and Synopia\'s rules disagree' && k.quotes[1][0] === 'Your CLAUDE.md, line 16', JSON.stringify(k));

// 5. the merged wording edited before it is chosen
await K.j(); await K.j();
check('j j: the merged wording, the suggestion shown', (await cardInfo()).focus === 2 && (await cardInfo()).merged === shown(C.notes.merged), JSON.stringify(await cardInfo()));
await K.i();
check('i opens the field in place, insert mode', await until(`document.activeElement?.id === 'qa-own' && __synopia.mode() === 'insert'`), JSON.stringify(await cardInfo()));
await ev(`document.getElementById('qa-own').select()`);
await type(MERGED);
await shot('merged');
await K.enter();
k = await cardInfo();
check('Enter saves: the field closes, the merged wording picked with your text', !k.field && k.on === 2 && k.merged === shown(MERGED) && k.choose === true, JSON.stringify(k));
await K.enter();
check('Enter chooses it: the merged text sent', await until(`__synopia.sent('harness').length === 3`) && (await sent('harness'))[2].choice === 'merged' && (await sent('harness'))[2].text === MERGED, JSON.stringify(await sent('harness')));
check('the toast: Merged wording saved', await until(`document.getElementById('toast').textContent === 'Merged wording saved. Sessions use it from their next start.'`), String(await toastText()));
check('no line is left', await until(`!document.querySelector('#conv .rules-line')`));

// 6. /rules: every finding, then what needs no decision; a decision changed
await sendBox('/rules');
check('/rules lists every finding with its choice', await until(`document.querySelectorAll('#conv .rules-card button.acc').length === 3`), JSON.stringify(await cardInfo()));
k = await cardInfo();
check('rows: each topic and its choice', JSON.stringify(k.rows) === JSON.stringify(['✓When to commitKeep mine', '✓Running the testsUse Synopia\'s', '✓Where notes goMerged wording']), JSON.stringify(k.rows));
check('then the clash, the overlap and the effect, one line each', JSON.stringify(k.also) === JSON.stringify(['Your skill greet is hidden in Synopia sessions; the bundled one runs.', 'Your CLAUDE.md line 4 and Synopia\'s rules both say to sign every commit.', 'With Synopia\'s rules, Claude stops at each milestone to run the tests.']), JSON.stringify(k.also));
check('its head says what was compared', /^Synopia's rules compared with your CLAUDE.md on \d+ \w+$/.test(k.why), k.why);
await shot('list');
await K.enter();
k = await cardInfo();
check('Enter opens When to commit with your choice picked', k.on === 1 && k.focus === 1 && k.quotes[1][1] === C.commit.theirs, JSON.stringify(k));
await K.k(); await K.space(); await K.enter();
check('a changed decision: the toast says so, the card closes', await until(`document.getElementById('toast').textContent === 'Changed to Synopia\\'s. Sessions use it from their next start.' && !document.querySelector('#conv .rules-card')`), String(await toastText()));
check('and no line comes back', (await lineText()) === null);

// 7. a question card takes the dock from the rules card
await sendBox('/rules');
await until(`!!document.querySelector('#conv .rules-card')`);
const req = { id: 'req-h1', kind: 'permission', toolName: 'Bash', toolUseId: 'toolu_h1', since: Date.now(), input: { command: 'npm test' }, cwd: DEMO };
await inject(c, { t: 'pending', sid: B, request: req });
check('a question card hides the rules card', await until(`!document.querySelector('#conv .rules-card') && !!document.querySelector('#conv .qa-card:not(.rules-card)')`));
await inject(c, { t: 'pending', sid: B, cleared: 'req-h1' });
check('answered, the rules card is back', await until(`!!document.querySelector('#conv .rules-card')`));

// 8. dark mode: the head stays neutral
await c.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
await until(`document.documentElement.dataset.theme === 'dark'`, 3000);
check('dark: the rules head is the sub grey, not the Needs you red', await ev(`(() => { const h = getComputedStyle(document.querySelector('#conv .rules-head')).backgroundColor, t = document.createElement('div');
  t.style.background = 'var(--sub)'; document.body.append(t); const sub = getComputedStyle(t).backgroundColor; t.remove(); return h === sub; })()`), await ev(`getComputedStyle(document.querySelector('#conv .rules-head')).backgroundColor`));
await shot('dark');
await K.esc();
c.print();
c.close();
