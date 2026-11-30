// Detached processes (R7.1, R7.2, R4.2, 2026-11-30) on a made-up session the scripted SDK drives: its `bash` steps run
// real `/bin/sh -c` calls with the session's mark in their environment (detached.ts), as Claude's Bash calls do. Two
// leave a job running with `nohup … &`: one writing to a log file, one to /dev/null; a third, `sleep 1` in the
// foreground, ends within its call and never shows. Each detached one is a card in the Main conversation tree with
// "detached", its command and a moving mark, and a sidebar sub-line; the file one's view is a read-only terminal with
// the file's lines, growing; the /dev/null one's says so. x, x asks "Stop this process?" and stops it: it moves to Past
// as "detached, stopped". After a backend restart (run.sh, phase after-restart) the other is found again with the same
// id, and is stopped there. The check kills what it started, whatever happened.
// usage: node detached.mjs make <claude-dir>   writes the fixture (run.sh does this first)
//        node detached.mjs <url> <state-dir> <claude-dir> [after-restart]; writes detached-*.png
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { records, writeScript, keyTable, shot as shotTo } from './helpers.mjs';

const S = 'd7d7d7d7-0000-4000-8000-0000000000d1';
const CWD = '/tmp/synopia-detached';
const { you, said } = records(CWD);
const files = (stateDir) => ({ log: path.join(stateDir, 'detached-measure.log'), started: path.join(stateDir, 'detached-started'), pids: path.join(stateDir, 'detached-pids.json') });
// the commands as Claude would run them; the first writes a line a second, so its view grows
const MEASURE = `sh -c 'echo measuring; i=0; while [ $i -lt 600 ]; do i=$((i+1)); echo "step $i"; sleep 1; done'`;
const QUIET = 'sleep 600';

if (process.argv[2] === 'make') {
  const claudeDir = process.argv[3], f = files(path.dirname(claudeDir));
  const dir = path.join(claudeDir, 'projects', '-tmp-synopia-detached');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${S}.jsonl`), you(S, 'd-u1', 0, 'Start the long measurement so it survives a crash.')
    + said(S, 'd-a1', 1, 'Started it detached with nohup.'));
  // the steps play again after the restart: the marker file keeps the jobs to one start
  const steps = [
    { after: 500, bash: `[ -e '${f.started}' ] || { touch '${f.started}'; nohup ${MEASURE} > '${f.log}' 2>&1 & nohup ${QUIET} > /dev/null 2>&1 & }` },
    { bash: 'sleep 1' },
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
const remember = async () => { for (const r of await runs()) seen.add(r.pid); fs.writeFileSync(f.pids, JSON.stringify([...seen])); };

try {
  await c.load(`${url}#${S.slice(0, 8)}`, `__synopia.current() === '${S}' && !!__synopia.mounted()`);
  if (phase !== 'after-restart') await before(); else await after();
} finally {
  if (phase === 'after-restart') killAll();
}
c.print(); c.close();

async function before() {
  check('both detached jobs reach the page, the foreground sleep never does', await c.until(`(__synopia.cur().detached || []).length === 2`, 15000), JSON.stringify(await runs()));
  await remember();
  const [m, q] = (await runs()).sort((a, b) => (a.cmd === QUIET) - (b.cmd === QUIET));
  check('their commands as the names, the top-level job only (not its children)', m?.cmd === `sh -c echo measuring; i=0; while [ $i -lt 600 ]; do i=$((i+1)); echo "step $i"; sleep 1; done` && q?.cmd === QUIET, JSON.stringify([m?.cmd, q?.cmd]));
  check('where their output goes: the file, /dev/null', await c.until(`(__synopia.cur().detached || []).map(r => r.out).sort().join() === 'file,null'`, 5000));
  check('the ids name the pid and its start', /^detached:\d+:\d+$/.test(m?.id ?? '') && m.id.startsWith(`detached:${m.pid}:`));
  fs.writeFileSync(path.join(stateDir, 'detached-quiet-id'), q.id);

  const cards = () => ev(`[...document.querySelectorAll('.rail .now .kid .card[data-bg^="detached:"]')].map(x => ({ id: x.dataset.bg, n: x.querySelector('.n').textContent, m: x.querySelector('.m').textContent, d: x.querySelector('.d').textContent, moving: x.querySelector('.ind').getAnimations({ subtree: true }).some(a => a.playState === 'running') }))`);
  await c.until(`document.querySelectorAll('.rail .card[data-bg^="detached:"]').length === 2`, 3000);
  const cs = await cards();
  check('a card each in the Main conversation tree: "detached", started at, a live age, a moving mark',
    cs.length === 2 && cs.every((x) => /^detached, started \d/.test(x.m) && /\d/.test(x.d) && x.moving), JSON.stringify(cs));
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
