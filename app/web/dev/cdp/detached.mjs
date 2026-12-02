// Detached runs (R7.1, R7.2, R4.2, FR-BG-09; 2026-11-30, 2026-12-01) on a made-up session the scripted SDK drives: its
// `bash` steps run real `/bin/sh -c` calls with the session's mark in their environment (detached.ts), as Claude's Bash
// calls do, with their transcript records. Two calls leave a job running with `nohup … &`: one writing to a log file,
// one to /dev/null. A third is a test run whose short-lived browser and driver re-parent to launchd while it runs and
// exit seconds after it: nothing of it ever shows. A fourth, `sleep 1` in the foreground, ends within its call and never
// shows. Each `nohup` job shows once, 30 s after its call (the minimum life), as a card in the Main conversation tree
// named by its call's description, with "detached" and a moving mark, and a sidebar sub-line; the file one's view is a
// read-only terminal with the file's lines, growing; the /dev/null one's says so. x, x asks "Stop this process?" and
// stops it: it moves to Past as "detached, stopped", alone there. After a backend restart (run.sh, phase after-restart)
// the other is found again with the same id, and is stopped there. The check kills what it started, whatever happened.
// usage: node detached.mjs make <claude-dir>   writes the fixture (run.sh does this first)
//        node detached.mjs <url> <state-dir> <claude-dir> [after-restart]; writes detached-*.png
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { records, writeScript, keyTable, shot as shotTo } from './helpers.mjs';

const S = 'd7d7d7d7-0000-4000-8000-0000000000d1';
const CWD = '/tmp/synopia-detached';
const { you, said } = records(CWD);
const files = (stateDir) => ({ log: path.join(stateDir, 'detached-measure.log'), started: path.join(stateDir, 'detached-started'), pids: path.join(stateDir, 'detached-pids.json'),
  // each job's pid as its call started it: run.sh's teardown kills these whatever happened (a run cut short by its
  // time limit, or a shell where `ps` shows no environment, so the mark below finds nothing)
  jobs: path.join(stateDir, 'jobs.pids') });
// the commands as Claude would run them; the first writes a line a second, so its view grows
const MEASURE = `sh -c 'echo measuring; i=0; while [ $i -lt 600 ]; do i=$((i+1)); echo "step $i"; sleep 1; done'`;
const QUIET = 'sleep 600';
// the Bash calls' descriptions: what the runs are named by
const M_NAME = 'Start the long measurement', Q_NAME = 'Keep a quiet job running', T_NAME = 'Run the browser tests';
// a test run: a "browser" and a "driver", each double-forked so launchd adopts it while the run goes on, exiting 6 and
// 8 s later, as a Playwright browser and its node driver do after the tests
const TESTS = `( /bin/sleep 6 > /dev/null 2>&1 & ) ; ( /bin/sh -c 'sleep 8' > /dev/null 2>&1 & ) ; sleep 2`;

if (process.argv[2] === 'make') {
  const claudeDir = process.argv[3], f = files(path.dirname(claudeDir));
  const dir = path.join(claudeDir, 'projects', '-tmp-synopia-detached');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${S}.jsonl`), you(S, 'd-u1', 0, 'Start the long measurement so it survives a crash.')
    + said(S, 'd-a1', 1, 'Started it detached with nohup.'));
  // the steps play again after the restart: the marker files keep the jobs to one start. Seconds apart, as Claude's
  // calls one after another are: a start window is whole seconds (detached.ts)
  const steps = [
    { after: 500, description: M_NAME, bash: `[ -e '${f.started}-m' ] || { touch '${f.started}-m'; nohup ${MEASURE} > '${f.log}' 2>&1 & echo $! >> '${f.jobs}'; }` },
    { after: 3000, description: Q_NAME, bash: `[ -e '${f.started}-q' ] || { touch '${f.started}-q'; nohup ${QUIET} > /dev/null 2>&1 & echo $! >> '${f.jobs}'; }` },
    { after: 3000, description: T_NAME, bash: TESTS },
    { after: 3000, bash: 'sleep 1' },
  ];
  writeScript(claudeDir, 'detached.mjs: made up', { [S]: { start: true, state: { status: 'idle', ago: 30000 }, steps } });
  process.exit(0);
}

const { connect } = await import('./cdp.mjs');
const [url, stateDir, , phase] = process.argv.slice(2);
const f = files(stateDir);
const c = await connect();
const { ev, check } = c;
const k = keyTable(c.key);
const shot = (name) => shotTo(c, path.join(stateDir, name));
const runs = () => ev(`__synopia.cur().detached || []`);
// What this check started, killed at the end of the last phase whatever happened (run.sh always runs it): every
// process with this made-up session's mark (only this check's jobs carry it), and every pid the page showed.
const seen = new Set(fs.existsSync(f.pids) ? JSON.parse(fs.readFileSync(f.pids, 'utf8')) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function killAll() {
  let marked = [];
  try {
    marked = execFileSync('/bin/ps', ['-wwxE', '-o', 'pid=,command='], { encoding: 'utf8', env: { LC_ALL: 'C' }, maxBuffer: 64 << 20 })
      .split('\n').filter((l) => l.includes(`SYNOPIA_SESSION=${S}`)).map((l) => Number(l.trim().split(' ')[0]));
  } catch { /* the pids alone */ }
  for (const pid of new Set([...seen, ...marked])) { if (pid > 1 && pid !== process.pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}
const remember = async () => { for (const r of await runs()) for (const pid of [r.pid, ...(r.pids || [])]) seen.add(pid); fs.writeFileSync(f.pids, JSON.stringify([...seen])); };

try {
  await c.load(`${url}#${S.slice(0, 8)}`, `__synopia.current() === '${S}' && !!__synopia.mounted()`);
  if (phase !== 'after-restart') await before(); else await after();
} finally {
  if (phase === 'after-restart') killAll();
}
c.print(); c.close();

async function before() {
  // every run the page shows, watched from the start: the test run's helpers must never be one, even for a moment
  const shown = new Map(), seenAt = new Map(), t0 = Date.now();
  for (let both = 0; Date.now() - t0 < 60000; await new Promise((r) => setTimeout(r, 250))) {
    const now = await runs();
    for (const r of now) { shown.set(r.id, r); if (!seenAt.has(r.id)) seenAt.set(r.id, Date.now() - r.at); }
    if (now.length) await remember(); // a shell job's top hides its mark from ps: killed by the pid the page showed
    if (now.length >= 2 && !both) both = Date.now();
    if (both && Date.now() - both > 5000) break; // and a while after, past the test run's own minimum life
  }
  const names = [...shown.values()].map((r) => r.description || r.cmd);
  check('the two `nohup` jobs reach the page, each once, under its Bash call\'s name', shown.size === 2 && names.sort().join('|') === [Q_NAME, M_NAME].sort().join('|'), JSON.stringify(names));
  check('the test run\'s browser and driver, and the foreground sleep, never show', ![...shown.values()].some((r) => r.description === T_NAME || /sleep [168]\b/.test(r.cmd) || /^\//.test(r.description || r.cmd)), JSON.stringify(names));
  check('not before they outlived their calls by 30 s', [...seenAt.values()].every((ms) => ms >= 29000), `first seen ${JSON.stringify([...seenAt.values()])} ms after they started`);
  await remember();
  const [m, q] = (await runs()).sort((a, b) => (a.description === Q_NAME) - (b.description === Q_NAME));
  check('one run per call, its command the call\'s', m?.description === M_NAME && m.cmd.includes('nohup sh -c') && q?.description === Q_NAME && q.cmd.includes(`nohup ${QUIET}`) && m.pids.length === 1 && q.pids.length === 1, JSON.stringify([m, q]));
  check('where their output goes: the file, /dev/null', await c.until(`(__synopia.cur().detached || []).map(r => r.out).sort().join() === 'file,null'`, 5000));
  check('the ids name the Bash call', /^detached:toolu_\w+$/.test(m?.id ?? '') && m.id !== q.id);
  fs.writeFileSync(path.join(stateDir, 'detached-quiet-id'), q.id);

  const cards = () => ev(`[...document.querySelectorAll('.rail .now .kid .card[data-bg^="detached:"]')].map(x => ({ id: x.dataset.bg, n: x.querySelector('.n').textContent, m: x.querySelector('.m').textContent, d: x.querySelector('.d').textContent, moving: x.querySelector('.ind').getAnimations({ subtree: true }).some(a => a.playState === 'running') }))`);
  await c.until(`document.querySelectorAll('.rail .card[data-bg^="detached:"]').length === 2`, 3000);
  const cs = await cards();
  check('a card each in the Main conversation tree: its call\'s name, "detached", started at, a live age, a moving mark',
    cs.length === 2 && cs.every((x) => /^detached, started \d/.test(x.m) && /\d/.test(x.d) && x.moving) && cs.some((x) => x.n.includes(M_NAME)) && cs.some((x) => x.n.includes(Q_NAME)), JSON.stringify(cs));
  check('the Main conversation card counts them as running in the background', await ev(`document.querySelector('.rail .main-row .m').textContent === '2 running in the background'`));
  check('the sidebar row has a sub-line each, marked as detached', await ev(`document.querySelectorAll('.row[data-id="${S}"] .r-agent[title="Detached process"]').length`) === 2);
  await shot('detached-tree.png');

  // the file one's view: a read-only terminal with the file's lines, growing while it runs
  await ev(`document.querySelector('.rail .card[data-bg="${m.id}"]').click()`);
  const lines = () => ev(`(__synopia.term()?.lines || []).join('\\n')`);
  check('its view is a terminal with the file\'s lines', await c.until(`__synopia.view() === '${m.id}' && /measuring\\nstep 1/.test((__synopia.term()?.lines || []).join('\\n'))`, 8000), await lines());
  const n = (t) => Math.max(0, ...[...t.matchAll(/step (\d+)/g)].map((x) => +x[1]));
  const was = n(await lines());
  check('it grows while the process runs', await c.until(`(() => { const t = (__synopia.term()?.lines || []).join('\\n'); return Math.max(0, ...[...t.matchAll(/step (\\d+)/g)].map(x => +x[1])) >= ${was + 2}; })()`, 8000), await lines());
  check('read-only: the terminal takes no keys', await ev(`__synopia.term()?.writable === false && !document.querySelector('[data-term-mode]')`));
  check('the header says what it is and where its output goes', await ev(`/Detached process, started/.test(document.querySelector('.c-now').textContent) && /isn't told when it ends/.test(document.querySelector('.c-meta').textContent) && /detached-measure\\.log/.test(document.querySelector('.c-meta').textContent)`));
  await shot('detached-view.png');

  // x, x stops it
  await k.x();
  check('x in its view asks "Stop this process?"', await c.until(`/^Stop this process\\?/.test(document.querySelector('.composer.asking .int-ask')?.textContent || '')`, 2000), await ev(`document.querySelector('.int-ask')?.textContent || ''`));
  await k.x();
  check('x again stops it: it ends', await c.until(`(__synopia.cur().detached || []).find(r => r.id === '${m.id}')?.end > 0`, 10000));
  check('the process is gone', !alive(m.pid));
  check('the view says it stopped', await c.until(`/^Stopped after/.test(document.querySelector('#log .bg-end')?.textContent || '')`, 3000), await ev(`document.querySelector('#log .bg-end')?.textContent || ''`));
  await ev(`document.querySelector('[data-back]').click()`);
  check('it moved to Past as "detached, stopped"', await c.until(`[...document.querySelectorAll('.rail .past .pr[data-bg="${m.id}"]')].some(x => /detached, stopped/.test(x.textContent))`, 5000));
  check('Past holds no other detached run: the test run\'s helpers never reach it', await ev(`document.querySelectorAll('.rail .past .pr[data-bg^="detached:"]').length`) === 1);
  check('the other one still runs, alone in the tree', await c.until(`document.querySelectorAll('.rail .now .card[data-bg^="detached:"]').length === 1`, 5000));

  // the /dev/null one's view says so
  await ev(`document.querySelector('.rail .card[data-bg="${q.id}"]').click()`);
  check('a job writing to /dev/null: its view says so, no terminal', await c.until(`__synopia.view() === '${q.id}' && /goes to \\/dev\\/null/.test(document.getElementById('log').textContent) && !document.querySelector('#log .term-box')`, 5000));
  await shot('detached-null.png');
}

async function after() {
  const qf = path.join(stateDir, 'detached-quiet-id');
  if (!fs.existsSync(qf)) { check('the first phase found the jobs', false); return; }
  const qid = fs.readFileSync(qf, 'utf8');
  check('after a backend restart the running one is found again, with the same id', await c.until(`(__synopia.cur().detached || []).some(r => r.id === '${qid}' && r.end === null)`, 15000), JSON.stringify(await runs()));
  check('and its card is back in the tree', await c.until(`!!document.querySelector('.rail .now .card[data-bg="${qid}"]')`, 3000));
  await ev(`document.querySelector('.rail .card[data-bg="${qid}"]').click()`);
  await c.until(`__synopia.view() === '${qid}'`, 3000);
  await k.x();
  await c.until(`/^Stop this process\\?/.test(document.querySelector('.composer.asking .int-ask')?.textContent || '')`, 2000);
  await k.x();
  check('stopped there: it ends', await c.until(`(__synopia.cur().detached || []).find(r => r.id === '${qid}')?.end > 0`, 10000));
  check('the process is gone', !alive(Number(qid.split(':')[1])));
}
