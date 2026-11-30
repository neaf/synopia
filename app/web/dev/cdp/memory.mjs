// The page's memory over a long day (2026-11-30, the web view held 1.1 GB after 2 hours with 6 sessions open): a
// scripted run of many session switches over long transcripts, each with its subagent, a shell view with a big
// output in its terminal, earlier pages and ⌘F, and a long Past. After a forced GC the JS heap stays under a bound,
// and doesn't grow from the second cycle to the last; the DOM's nodes and listeners don't either. Coming back to a
// session still lands where you were (R3.9), with no other range shown first. Invented data only, never committed.
// usage: node memory.mjs make <claude-dir>   writes the sessions and their shells' output (run.sh does this first)
//        node memory.mjs <url> <state-dir>
// SYNOPIA_MEMORY_LOG=1 prints the numbers of each cycle.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { records, writeScript, keyTable, png } from './helpers.mjs';

const K = 6, N = 1200, AT = N - 41, SUB = 300, SHELLS = 60, CYCLES = 10, PAST = 50, CWD = '/tmp/synopia-memory';
const sid = (k) => `a${k}a${k}a${k}a${k}-0000-4000-8000-0000000000a${k}`;
const AID = (k) => `b${k}b${k}b${k}b${k}`;
const ts = (s) => new Date(Date.UTC(2026, 10, 30, 8, 0, 0) + s * 4000).toISOString();
const R = records(CWD, ts);
const words = (i, n = 12) => Array.from({ length: n + (i * 7) % 23 }, (_, w) => `word${(i + w) % 97}`).join(' ');
const reply = (i) => i % 15 === 1
  ? `Reply ${i}. The numbers so far:\n\n| step | files | time |\n|---|---:|---:|\n${Array.from({ length: 8 }, (_, r) => `| part ${r} of ${i} | ${r * 7 + i} | ${r + 1}.${i % 10} s |`).join('\n')}\n\n${words(i)}`
  : `Reply ${i}. ${words(i, 30)}\n\n\`\`\`js\n${Array.from({ length: 6 }, (_, r) => `const v${r} = compute(${i}, ${r}); // ${words(i + r, 4)}`).join('\n')}\n\`\`\`\n\n${words(i + 1, 20)}`;
const out = (i) => Array.from({ length: 80 }, (_, r) => `line ${r} of step ${i}: ${words(i + r, 6)}`).join('\n');

let SHOT = null; // a made-up 2560 x 1640 screenshot (a Retina page shot), 16 MB decoded
function session(k, tasks) {
  SHOT ||= { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png(2560, 1640).toString('base64') } };
  const S = sid(k);
  let body = '';
  for (let i = 0; i < N; i++) {
    if (i % 2 === 0) { body += R.you(S, `${k}m${i}`, i, `Prompt ${i}: ${words(i)}`); continue; }
    if (i % 6 === 3) { // a Bash step with a long result
      body += R.tool(S, `${k}t${i}`, i, `toolu_${k}t${i}`, 'Bash', { command: `node scripts/step-${i}.mjs --all`, description: `Run step ${i}` });
      body += R.rec(S, { type: 'user', uuid: `${k}r${i}`, timestamp: ts(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${k}t${i}`, content: out(i) }] } });
      continue;
    }
    if (i % 18 === 5 && (i - 5) / 18 < SHELLS) { // a background shell that ended: its Past line, its output file
      const n = (i - 5) / 18, id = `toolu_${k}b${n}`, file = path.join(tasks, `${k}b${n}.output`);
      fs.writeFileSync(file, Array.from({ length: 1500 }, (_, r) => `\x1b[32mok\x1b[0m ${String(r).padStart(5, '0')} built page-${r}.html of part ${n} in ${r % 97} ms\n`).join(''));
      body += R.tool(S, `${k}g${i}`, i, id, 'Bash', { command: `npm run build:${n}`, description: `Build part ${n}`, run_in_background: true });
      body += R.rec(S, { type: 'user', uuid: `${k}h${i}`, timestamp: ts(i), toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: `${k}b${n}` },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `Command running in background with ID: ${k}b${n}. Output is being written to: ${file} You will be notified when it completes.` }] } });
      body += R.rec(S, { type: 'user', uuid: `${k}n${i}`, timestamp: ts(i + 1), message: { role: 'user', content: `<task-notification>\n<task-id>${k}b${n}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<output-file>${file}</output-file>\n<status>completed</status>\n<summary>Built part ${n}</summary>\n</task-notification>` } });
      continue;
    }
    if (i % 40 === 11) { // a Read of a screenshot: a thumbnail in the log, decoded at its full size
      body += R.tool(S, `${k}i${i}`, i, `toolu_${k}i${i}`, 'Read', { file_path: `${CWD}/shots/page-${i}.png` });
      body += R.rec(S, { type: 'user', uuid: `${k}ir${i}`, timestamp: ts(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${k}i${i}`, content: [SHOT] }] } });
      continue;
    }
    if (i === AT) { // the subagent, late enough for its Past line to be among the newest
      body += R.tool(S, `${k}a${i}`, i, `toolu_${k}ag`, 'Agent', { description: `Survey part ${k}`, subagent_type: 'Explore', prompt: 'made-up' });
      body += R.rec(S, { type: 'user', uuid: `${k}ar${i}`, timestamp: ts(i + 1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${k}ag`, content: 'Surveyed.' }] } });
      continue;
    }
    body += R.said(S, `${k}m${i}`, i, reply(i));
  }
  return body;
}
function subagent(k) {
  const side = (o) => R.rec(sid(k), { isSidechain: true, agentId: AID(k), ...o });
  let body = side({ type: 'user', uuid: `${k}s-start`, timestamp: ts(AT), message: { role: 'user', content: `Survey part ${k}.` } });
  for (let i = 1; i < SUB; i++) body += side({ type: 'assistant', uuid: `${k}s${i}`, timestamp: ts(AT), message: { id: `msg_${k}s${i}`, role: 'assistant', content: [{ type: 'text', text: `Step ${i}. ${words(i, 25)}` }] } });
  return body;
}

if (process.argv[2] === 'make') {
  const dir = process.argv[3], proj = path.join(dir, 'projects', '-tmp-synopia-memory'), tasks = path.join(dir, 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  for (let k = 0; k < K; k++) {
    const sub = path.join(proj, sid(k), 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(proj, `${sid(k)}.jsonl`), session(k, tasks));
    fs.writeFileSync(path.join(sub, `agent-${AID(k)}.jsonl`), subagent(k));
    fs.writeFileSync(path.join(sub, `agent-${AID(k)}.meta.json`), JSON.stringify({ agentType: 'Explore', description: `Survey part ${k}`, toolUseId: `toolu_${k}ag`, finished: true }));
  }
  writeScript(dir, 'memory.mjs: made up, six long sessions with no turns', {});
  process.exit(0);
}

const { connect, sleep } = await import('./cdp.mjs');
const [url] = process.argv.slice(2);
const c = await connect(undefined, 300_000);
const { ev, cdp, check, until, key } = c;
const KT = keyTable(key);
const LOG = !!process.env.SYNOPIA_MEMORY_LOG;
await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
await c.load(url + `#${sid(0).slice(0, 8)}`, `__synopia.current() === '${sid(0)}'`);

// the JS heap after a forced GC, and the DOM's counts (documents, nodes, listeners)
async function measure() {
  for (let i = 0; i < 3; i++) await cdp('HeapProfiler.collectGarbage');
  const heap = (await cdp('Runtime.getHeapUsage')).result.usedSize;
  const d = (await cdp('Memory.getDOMCounters')).result;
  return { heap, nodes: d.nodes, listeners: d.jsEventListeners, docs: d.documents, rss: rss() };
}
// the renderer processes' resident memory (the page's whole process, as `footprint` sees WebKit's), in bytes
let renderers = null;
function rss() {
  try { return execFileSync('ps', ['-o', 'rss=', '-p', renderers.join(',')], { encoding: 'utf8' }).trim().split(/\s+/).reduce((a, n) => a + 1024 * +n, 0); } catch { return 0; }
}
// this run's browser: the one listening on its debugging port; its renderers are its children
try {
  const browser = execFileSync('lsof', ['-ti', `tcp:${process.env.SYNOPIA_CHROME_PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split('\n')[0];
  renderers = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/))
    .filter(([, ppid, ...cmd]) => ppid === browser && cmd.includes('--type=renderer')).map(([pid]) => pid);
} catch { renderers = []; }
await cdp('HeapProfiler.enable');
const mb = (n) => (n / 1024 / 1024).toFixed(1);
const restored = (s, v = '') => until(`__synopia.mounted() === '${s}|${v}' && !__synopia.restoring()`, 15000);
// what the log shows: its first and last item blocks, and the block at the top of the screen with its place
const place = () => ev(`(() => { const log = document.getElementById('log'); if (!log) return null; const top = log.getBoundingClientRect().top;
  const el = [...log.querySelector('.log-inner').children].find(e => !/^(earlier|day:|live|stream|held:|queue)/.test(e.dataset.key || '') && e.getBoundingClientRect().bottom > top);
  return el ? { key: el.dataset.key, y: Math.round(el.getBoundingClientRect().top - top) } : null; })()`);
const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`);

// One session's visit in cycle n: in from the sidebar (the first time, two earlier pages), the subagent and back,
// another shell's view from Past each cycle (its output in the terminal) and back, a step's whole result ("Show all",
// another step each cycle), ⌘F in the log, then a scroll to mid-way, which the next visit must land on again.
const seen = { past: new Set() }; // the Past lines drawn on each visit
const BIG = Array.from({ length: 4000 }, (_, r) => `full line ${r}: ${words(r, 6)}`).join('\n');
async function visit(k, n) {
  const S = sid(k), first = n === 0;
  const want = first ? null : await ev(`window.__memPlace?.[${JSON.stringify(S)}] ?? null`);
  if (!first) {
    await ev(`(() => { window.__memFrames = []; const snap = () => { const inner = document.querySelector('#log .log-inner'); if (!inner) return;
      const keys = [...inner.children].map(e => e.dataset.key).filter(k => !/^(earlier|day:|live|stream|held:|queue)/.test(k || ''));
      if (keys.length) __memFrames.push(keys[0] + '…' + keys[keys.length - 1] + ':' + keys.length); };
      window.__memObs?.disconnect(); window.__memObs = new MutationObserver(snap); __memObs.observe(document.getElementById('conv'), { childList: true, subtree: true }); })()`);
  }
  await click(`#groups .row[data-id="${S}"]`);
  if (!(await restored(S))) return `not restored: ${JSON.stringify(await ev('__synopia.readiness()'))}`;
  await sleep(60);
  if (!first) {
    await ev(`window.__memObs.disconnect()`);
    const got = await place(), frames = await ev(`[...new Set(__memFrames)]`);
    if (!want || !got || got.key !== want.key || Math.abs(got.y - want.y) > 1) return `landed at ${JSON.stringify(got)}, was ${JSON.stringify(want)}`;
    if (frames.length !== 1) return `the log showed ${frames.length} ranges: ${frames.slice(0, 3).join(', ')}`;
  } else {
    for (let p = 0; p < 2; p++) {
      const n = await ev(`__synopia.cur().items.length`);
      await click('#log .earlier button');
      if (!(await until(`__synopia.cur().items.length > ${n}`, 8000))) return 'no earlier page';
    }
  }
  await click(`#conv [data-agent="${AID(k)}"]`);
  if (!(await restored(S, AID(k)))) return `no subagent view: ${JSON.stringify(await ev('__synopia.readiness()'))}`;
  await click('#conv [data-back]');
  if (!(await restored(S))) return 'not back from the subagent';
  seen.past.add(await ev(`document.querySelectorAll('#conv .rail .past .pr').length`));
  const shell = `toolu_${k}b${SHELLS - 1 - (n % PAST)}`;
  await click(`#conv .rail [data-bg="${shell}"]`);
  if (!(await restored(S, shell)) || !(await until(`(__synopia.term()?.lines.length || 0) > 100`, 8000))) return 'no shell view';
  await click('#conv [data-back]');
  if (!(await restored(S))) return 'not back from the shell view';
  await ev(`__synopia.inject({ t: 'toolOutput', sid: ${JSON.stringify(S)}, agent: null, toolUseId: 'toolu_${k}t${N - 3 - 6 * n}', text: ${JSON.stringify(BIG)} + ' ${n}' })`);
  await KT.cmdF();
  await cdp('Input.insertText', { text: 'word42' });
  if (!(await until(`/ of /.test(__synopia.find().count)`, 8000))) return `find: ${JSON.stringify(await ev('__synopia.find()'))}`;
  await KT.esc();
  await ev(`(() => { const log = document.getElementById('log'); log.scrollTop = Math.round(log.scrollHeight * ${0.3 + 0.05 * k}); log.dispatchEvent(new Event('scroll')); })()`);
  await sleep(120);
  await ev(`(window.__memPlace ||= {})[${JSON.stringify(S)}] = null`);
  const p = await place();
  await ev(`window.__memPlace[${JSON.stringify(S)}] = ${JSON.stringify(p)}`);
  return null;
}

const runs = [], t0 = Date.now();
let failed = null;
for (let n = 0; n < CYCLES && !failed; n++) {
  for (let k = 0; k < K && !failed; k++) { const e = await visit(k, n); if (e) failed = `cycle ${n + 1}, session ${k}: ${e}`; }
  const m = await measure(); runs.push(m);
  if (LOG) console.log(`cycle ${n + 1}: heap ${mb(m.heap)} MB, renderer ${mb(m.rss)} MB, nodes ${m.nodes}, listeners ${m.listeners}, ${Math.round((Date.now() - t0) / 1000)} s`);
}
// SYNOPIA_MEMORY_DUMP=1: the renderer's memory by allocator at the end (Chrome's memory-infra), for finding what holds it
if (process.env.SYNOPIA_MEMORY_DUMP) {
  const events = [];
  c.onEvent((m) => { if (m.method === 'Tracing.dataCollected') events.push(...m.params.value); });
  await cdp('Tracing.start', { traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], memoryDumpConfig: { triggers: [] } }, transferMode: 'ReportEvents' });
  console.log(JSON.stringify((await cdp('Tracing.requestMemoryDump', { deterministic: true, levelOfDetail: 'detailed' })).result));
  const done = new Promise((r) => c.onEvent((m) => { if (m.method === 'Tracing.tracingComplete') r(); }));
  await cdp('Tracing.end'); await done;
  for (const e of events.filter((e) => e.name === 'periodic_interval' || e.ph === 'v')) {
    const dumps = e.args?.dumps?.allocators || {}, rows = [];
    for (const [name, d] of Object.entries(dumps)) { const sz = parseInt(d.attrs?.size?.value || '0', 16), al = parseInt(d.attrs?.allocated_objects_size?.value || '0', 16); if ((name.split('/').length <= 2 || name.startsWith('blink_gc')) && sz > 2 * 1024 * 1024) rows.push([name, mb(sz), al ? 'alloc ' + mb(al) : '']); }
    if (rows.length) console.log(`pid ${e.pid}:`, rows.sort((a, b) => b[1] - a[1]).slice(0, 25).map((r) => r.join(' ')).join(' | '));
  }
}
check('every visit worked and came back where it was, with one range shown', failed === null, failed || '');
check(`Past draws its newest ${PAST} of ${SHELLS + 1} lines`, seen.past.size === 1 && seen.past.has(PAST), JSON.stringify([...seen.past]));
check('the sessions not in view hold no items, nor do their subagents', await ev(`__synopia.data().filter(s => s.id !== __synopia.current()).every(s => !s.items.length && s.agents.every(a => !a.items?.length))`));
const second = runs[1], last = runs[runs.length - 1], BOUND = 16 * 1024 * 1024;
check(`the JS heap after a GC stays under ${mb(BOUND)} MB`, !!last && Math.max(...runs.map((r) => r.heap)) < BOUND, runs.map((r) => mb(r.heap)).join(' '));
check('the heap doesn\'t grow from the second cycle to the last (10% slack)', !!last && last.heap <= second.heap * 1.1, `${mb(second?.heap || 0)} -> ${mb(last?.heap || 0)} MB`);
check('nor do the DOM\'s nodes (5% slack)', !!last && last.nodes <= second.nodes * 1.05, `${second?.nodes} -> ${last?.nodes}`);
check('nor its listeners', !!last && last.listeners <= second.listeners, `${second?.listeners} -> ${last?.listeners}`);
console.log(`heap after GC: cycle 2 ${mb(second?.heap || 0)} MB, cycle ${runs.length} ${mb(last?.heap || 0)} MB; nodes ${second?.nodes} -> ${last?.nodes}`);
c.print(); c.close();
