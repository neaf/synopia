// The handover to a new daemon (daemon.ts handOver, startSuccessor), on a copy of the backend whose code
// each test changes: a new daemon that exits at once or stays silent past the wait leaves the old one
// running with a toast; an update waits while work runs, is put off when work starts while the new
// daemon loads, tries again only after the next code reading, and then hands over with daemon.json's
// `handover`. The waits are cut short by the test-only --update-read-ms and --successor-ms. The work
// is a card the test answers, so no case depends on how fast the machine is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { readDaemonInfo } from '../src/daemon-files.ts';
import { backendCopy, connectPage, shellDaemon, waitFor, fixtureCopy, scripted, api, tmp, watchDaemonJson, killAll, START_MS } from './daemon-harness.ts';

const S1 = '11111111-0000-4000-8000-000000000001', S2 = '22222222-0000-4000-8000-000000000002';
const TOAST = "The new backend didn't start, so this one goes on. See daemon.log.";
const FAST = ['--update-read-ms', '200'];

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = (pid: number | undefined) => { if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };
// The processes other than the daemon `pid` whose command line names `stateDir`: the new daemons it started.
const successors = (stateDir: string, pid: number) => (spawnSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout ?? '').split('\n')
  .filter((l) => l.includes(stateDir)).map((l) => Number(l.trim().split(/\s+/)[0])).filter((p) => p > 0 && p !== pid && p !== process.pid && alive(p));
const cycleOf = (log: string, event: string) => [...log.matchAll(new RegExp(`${event.replace('.', '\\.')}[^\\n]* cycle=(\\d+)`, 'g'))].map((m) => Number(m[1]));

test('handover', { concurrency: true }, async (t) => {
  const runs: Promise<void>[] = [];
  runs.push(t.test('restart: a new daemon that exits at once leaves this one, with a toast', async () => {
    const { main } = backendCopy();
    const d = await shellDaemon(['--claude-dir', tmp('claude'), '--successor-ms', '5000'], main);
    try {
      const page = await connectPage(d.info);
      writeFileSync(main, 'process.exit(1);\n'); // the new code fails as it loads
      assert.equal((await api(d.info, 'restart', { method: 'POST' })).status, 200);
      assert.equal((await page.next('toast', () => true, START_MS)).text, TOAST);
      assert.match(d.log(), /handover\.start reason=restart/);
      assert.match(d.log(), /handover\.failed reason=restart/);
      assert.doesNotMatch(d.log(), /backend\.stop/);
      assert.equal((await (await api(d.info, 'ping')).json()).pid, d.info.pid, 'the old daemon still answers');
      assert.deepEqual(readDaemonInfo(d.stateDir), d.info, 'and keeps daemon.json, with no handover');
      await page.close();
    } finally {
      await d.stop();
      killAll(d.stateDir);
    }
  }));

  runs.push(t.test('restart: a new daemon silent past the wait is ended, this one stays, with a toast', async () => {
    const { main, dir } = backendCopy();
    const d = await shellDaemon(['--claude-dir', tmp('claude'), '--successor-ms', '3000'], main);
    const pidFile = join(dir, 'successor.pid');
    try {
      const page = await connectPage(d.info);
      // the new code starts and never says it loaded
      writeFileSync(main, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
      const t0 = Date.now();
      assert.equal((await api(d.info, 'restart', { method: 'POST' })).status, 200);
      // The new daemon is found by its command line (it inherits --state-dir), not by the pid its code writes: on a
      // loaded machine Node can take the whole 3 s to load that code, and the old daemon ends it first, rightly.
      const next = await waitFor(() => successors(d.stateDir, d.info.pid)[0], START_MS, 'the new daemon');
      assert.ok(next > 0);
      assert.equal((await page.next('toast', () => true, START_MS)).text, TOAST);
      assert.ok(Date.now() - t0 >= 2900, `the toast after the wait, not ${Date.now() - t0} ms`);
      assert.match(d.log(), /handover\.failed reason=restart/);
      await waitFor(() => !alive(next) && successors(d.stateDir, d.info.pid).length === 0, START_MS, 'the silent daemon to be ended');
      assert.equal((await (await api(d.info, 'ping')).json()).pid, d.info.pid);
      await page.close();
    } finally {
      kill(existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : undefined); // its command line is the test's code
      await d.stop();
      killAll(d.stateDir);
    }
  }));

  runs.push(t.test('update: pending while work runs, put off when work starts as the new daemon loads, handed over on the next reading', async () => {
    const { main, dir } = backendCopy();
    const gate = join(dir, 'work-started');
    // the fixture with two scripted sessions: S2's process waits on a question card, so the daemon is
    // busy until it is answered (then it works 50 ms); a message to S1 starts one long turn that
    // waits on a card of its own, so the daemon is busy, whatever the load, until the test answers it
    const claude = fixtureCopy();
    const scriptFile = join(claude, 'sdk-script.json');
    const script = JSON.parse(readFileSync(scriptFile, 'utf8'));
    const s2 = script.sessions[S2];
    for (const st of s2.steps) if (st.after) st.after = 50;
    const hold = { id: 'req-hold-1', tool: 'AskUserQuestion', toolUseId: 'toolu_hold1', input: { questions: [
      { question: 'Go on?', header: 'Go', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] } };
    const end = [{ message: { type: 'result', subtype: 'success', is_error: false, result: '', duration_ms: 1, num_turns: 1 } },
      { message: { type: 'system', subtype: 'session_state_changed', state: 'idle' } }];
    script.sessions = { [S1]: { start: true, onSend: [{ ask: hold }, ...end] }, [S2]: s2 };
    writeFileSync(scriptFile, JSON.stringify(script));
    // the new daemon's wait is the harness's hang guard for a start (START_MS), not cut short and not the default
    // 20 s: this case is about the work, and on a loaded machine a start passed 20 s (2026-12-03), when the old
    // daemon gave up on it (handover.failed, never handed over)
    const d = await shellDaemon([...scripted(claude), ...FAST, '--successor-ms', String(START_MS)], main);
    try {
      const page = await connectPage(d.info);
      assert.equal(page.hello.update, false);
      // new code that finishes loading only once the test has seen the work start (the gate file), so the work
      // always starts while it loads: an event, not a 300 ms head start a loaded machine can miss
      const wait = `await new Promise((ok) => { const t = setInterval(() => { if (__gate(${JSON.stringify(gate)})) { clearInterval(t); ok(); } }, 20); });\n`;
      writeFileSync(main, `import { existsSync as __gate } from 'node:fs';\n${wait}${readFileSync(main, 'utf8')}`);
      // the same new hash on two readings: pending, and the page says so
      assert.equal((await page.next('update', (m) => m.pending === true, START_MS)).pending, true);
      await new Promise((ok) => setTimeout(ok, 300));
      assert.doesNotMatch(d.log(), /handover\.start/, 'not while a card waits');
      // answered: the script works 50 ms, then nothing runs and the handover starts
      page.send({ t: 'answer', sid: S2, requestId: 'req-question-1', answer: { questions: [{ picks: ['No'] }, { picks: ['Blog'] }] } });
      await waitFor(() => /handover\.start reason=update/.test(d.log()), START_MS, 'handover.start');
      // work starts while the new daemon loads: put off. The new daemon loads once S1's card waits.
      const at = page.frames.length;
      page.send({ t: 'send', id: 'a1', sid: S1, text: 'One more pass over the demo notes.' });
      await page.next('session', (m) => m.id === S1 && (m.state as { needsYou?: unknown } | undefined)?.needsYou != null, START_MS, at);
      writeFileSync(gate, '');
      // the deferral comes once the new daemon has loaded its modules: a process start, so the harness's 20 s for one
      await waitFor(() => /handover\.deferred/.test(d.log()), START_MS, 'handover.deferred');
      assert.equal(d.child.exitCode, null, 'the old daemon goes on');
      assert.deepEqual(readDaemonInfo(d.stateDir), d.info);
      await new Promise((ok) => setTimeout(ok, 300)); // readings go on while the work runs
      assert.equal(cycleOf(d.log(), 'handover.start').length, 1, 'no try while the work runs');
      // nothing runs again: after the next reading it hands over, marking daemon.json for the shell
      const exited = once(d.child, 'exit');
      const fresh = waitFor(() => { const r = readDaemonInfo(d.stateDir); return r && r.pid !== d.info.pid ? r : null; }, START_MS, 'the new daemon.json'); // a process start too
      page.send({ t: 'answer', sid: S1, requestId: 'req-hold-1', answer: { questions: [{ picks: ['Yes'] }] } });
      const seen = await watchDaemonJson(d.stateDir, fresh);
      const n = await fresh; // first: a new daemon that never came fails here, not in a wait for an exit that never comes
      const [code] = await exited;
      assert.equal(code, 0);
      const [deferred] = cycleOf(d.log(), 'handover.deferred'), starts = cycleOf(d.log(), 'handover.start');
      assert.equal(starts.length, 2, 'one try after the deferral, not one per idle second');
      assert.ok(starts[1] > deferred, `the retry on a new reading (deferred at ${deferred}, retried at ${starts[1]})`);
      const marked = seen.find((i) => i.handover);
      assert.ok(marked, 'daemon.json had a handover before the new daemon wrote its own');
      assert.equal(marked.pid, d.info.pid);
      assert.deepEqual(marked.handover, { reason: 'update', successor: n.pid });
      assert.equal(n.handover, undefined);
      assert.match(d.log(), /backend\.stop reason=update/);
      assert.equal((await (await api(n, 'ping')).json()).pid, n.pid);
      assert.equal((await api(n, 'stop', { method: 'POST' })).status, 200);
      await waitFor(() => !alive(n.pid), START_MS, 'the new daemon to stop');
    } finally {
      await d.stop();
      killAll(d.stateDir); // each new daemon it started, waiting or running
    }
  }));
  await Promise.all(runs);
});
