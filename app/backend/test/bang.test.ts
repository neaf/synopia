// Bash mode (R5.13): the run (cwd, env, cap, exit code, the kill on interrupt), the CLI's record
// shapes, and the delivery to the session as context that starts no turn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bang, bashInput, bashNote, bashOutput, parseBashInput, parseBashOutput, splitBash, took, typedLine, BANG_CAP } from '../src/bang.ts';
import type { BangRun, BangOptions } from '../src/bang.ts';
import { InputWatch, looksLikePrompt, plainText } from '../src/pty.ts';
import { reaper } from '../src/reap.ts';
import { Terms } from '../src/terms.ts';
import { cardAt, CARD_AFTER_MS } from '../src/runs.ts';
import { sessionState } from '../src/status.ts';
import { Transcript } from '../src/transcript.ts';
import { Transcripts } from '../src/transcripts.ts';
import { Publisher } from '../src/publisher.ts';
import { Sessions } from '../src/sessions.ts';
import { openStore } from '../src/store.ts';
import { emit, fakeQuery } from './support/fake-query.ts';
import { own, endOwned } from './support/procs.ts';
import type { Client } from '../src/server.ts';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-bang-')));
const ID = '0b0b0b0b-1111-4222-8333-444444444444';

function run(cmd: string, o: Partial<BangOptions> = {}): Promise<{ run: BangRun }> {
  return new Promise((resolve) => {
    new Bang({ id: ID, cmd, cwd: o.cwd ?? tmp(), shell: '/bin/sh', tickMs: 5, ...o, onUpdate: () => {}, onDone: (r) => resolve({ run: { ...r } }) });
  });
}

test('bang: runs in the folder with the given env, stdout and stderr apart, the exit code', async () => {
  const cwd = tmp();
  const { run: r } = await run('pwd; echo "v=$SYNOPIA_BANG_T"; echo hi; echo err >&2; exit 3', { cwd, env: { ...process.env, SYNOPIA_BANG_T: 'made-up' } });
  assert.equal(r.out, `${cwd}\nv=made-up\nhi\n`);
  assert.equal(r.err, 'err\n');
  assert.equal(r.exit, 3);
  assert.equal(r.running, false);
  assert.equal(r.interrupted, false);
  assert.equal(r.cut, false);
});

test('bang: the command is one argument of $SHELL -c, never interpolated', async () => {
  const { run: r } = await run(`printf '%s\\n' "a'b" '$HOME'`);
  assert.equal(r.out, "a'b\n$HOME\n");
  assert.equal(r.exit, 0);
});

test('bang: $SHELL from the env when no shell is given', async () => {
  const { run: r } = await run('echo $0', { shell: undefined, env: { ...process.env, SHELL: '/bin/sh' } });
  assert.equal(r.out.trim(), '/bin/sh');
});

test('bang: output past the cap is cut at 30,000 characters together', async () => {
  assert.equal(BANG_CAP, 30_000);
  const { run: r } = await run('yes abcdefghi | head -c 50000; yes e | head -c 100 >&2');
  assert.equal(r.out.length + r.err.length, BANG_CAP);
  assert.equal(r.cut, true);
  const small = await run('yes x | head -c 400', { cap: 100 });
  assert.equal(small.run.out.length, 100);
});

// Waits for a condition, checked every 10 ms: the tests below wait on what the shell did, never on a guess at how
// long it takes to start (under load a fixed 200 ms read a file not written yet, or killed it before its trap).
const waitUntil = async (ok: () => boolean, what: string, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('bang: kill ends the whole group (TERM), and KILL follows for what ignores TERM', async () => {
  const dir = tmp();
  let bang!: Bang;
  const done = new Promise<BangRun>((resolve) => {
    bang = new Bang({ id: ID, cmd: `sleep 30 & echo $! > child.tmp; mv child.tmp child; wait`, cwd: dir, shell: '/bin/sh', onUpdate: () => {}, onDone: (r) => resolve({ ...r }) });
  });
  const file = path.join(dir, 'child');
  await waitUntil(() => fs.existsSync(file), 'the background child'); // written whole, then moved into place
  const child = Number(fs.readFileSync(file, 'utf8'));
  bang.kill();
  const r = await done;
  assert.equal(r.interrupted, true);
  assert.equal(r.exit, 143, '128 + SIGTERM');
  await waitUntil(() => gone(child), 'its background child to go with the group');

  const dir2 = tmp();
  let b2!: Bang;
  let ready!: () => void;
  const trapped = new Promise<void>((res) => { ready = res; });
  const done2 = new Promise<BangRun>((resolve) => {
    b2 = new Bang({ id: ID, cmd: `trap '' TERM; echo ready; while :; do sleep 0.05; done`, cwd: dir2, shell: '/bin/sh', tickMs: 5, killAfterMs: 300,
      onUpdate: (u) => { if (u.out.includes('ready')) ready(); }, onDone: (r) => resolve({ ...r }) });
  });
  await trapped; // TERM is ignored from here on
  const t0 = Date.now();
  b2.kill();
  const r2 = await done2;
  assert.equal(r2.exit, 137, '128 + SIGKILL');
  assert.ok(Date.now() - t0 >= 295, 'after the KILL delay');
});

test('bang: a folder that is gone fails to start', async () => {
  const { run: r } = await run('echo x', { cwd: path.join(tmp(), 'gone') });
  assert.match(r.error ?? '', /couldn't start/);
});

test('bang: a spawn that throws ends the run after the constructor, never inside it', async () => {
  let inside = true;
  let done: BangRun | null = null;
  new Bang({ id: ID, cmd: 'echo \0x', cwd: tmp(), shell: '/bin/sh', onUpdate: () => {}, onDone: (r) => { assert.equal(inside, false, 'not from the constructor'); done = r; } });
  inside = false;
  await new Promise((r) => setTimeout(r, 10));
  assert.match((done as BangRun | null)?.error ?? '', /couldn't start/);
});

test('bang: no SIGKILL waits once its tree is gone', async () => {
  let bang!: Bang;
  const done = new Promise<void>((resolve) => {
    bang = new Bang({ id: ID, cmd: 'sleep 30', cwd: tmp(), shell: '/bin/sh', killAfterMs: 60_000, onUpdate: () => {}, onDone: () => resolve() });
  });
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  bang.kill();
  await done;
  await reaper.settled();
  assert.ok(Date.now() - t0 < 5000, 'the end settled as the tree went, not after the 60 s grace');
});

test('bang: its stop ends a stopped tree too (SIGCONT first), children that left the group included', async () => {
  const dir = tmp();
  let bang!: Bang;
  const done = new Promise<BangRun>((resolve) => {
    bang = new Bang({ id: ID, cmd: `sleep 30 & node -e "require('child_process').spawn('sleep',['30'],{detached:true,stdio:'ignore'});setInterval(()=>{},1e6)" & echo $! > ready.tmp; mv ready.tmp ready; wait`,
      cwd: dir, shell: '/bin/sh', onUpdate: () => {}, onDone: (r) => resolve({ ...r }) });
  });
  await waitUntil(() => fs.existsSync(path.join(dir, 'ready')), 'the tree to start');
  const group = (bang as unknown as { pty: { group(): number | null } }).pty.group() as number;
  try {
    let tree: { pid: number }[] = [];
    const t1 = Date.now() + 10_000;
    while (Date.now() < t1) {
      const t = await reaper.take(group);
      own(t); // so the test's end finds node's detached sleep after node is gone
      if ((tree = t).length >= 5) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(tree.length >= 5, 'the sh, the command, its sleep, node and node\'s own sleep');
    // the test's own processes; one the walk saw on its way out (the `mv`, a slow-starting node's helper) may be gone
    for (const m of tree) try { process.kill(m.pid, 'SIGSTOP'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
    bang.kill();
    const r = await done;
    await reaper.settled();
    assert.equal(r.interrupted, true);
    for (const m of tree) assert.ok(gone(m.pid), `pid ${m.pid} is gone`);
  } finally {
    await endOwned(); // on a failure too: a stopped process never ends by itself
  }
});

test('bang: the cap counts code points, never splits a pair, and the cut line names the cap', async () => {
  const { run: r } = await run(`printf '\\360\\237\\230\\200%.0s' 1 2 3 4 5`, { cap: 3 });
  assert.equal(r.out, '😀😀😀');
  assert.equal(r.cut, true);
  assert.equal(bashOutput({ out: 'x', err: '', cut: true, exit: 0 }, 3), '<bash-stdout>x</bash-stdout><bash-stderr>[Output cut at 3 characters]</bash-stderr>');
});

test('delivery: a command that cannot spawn toasts, and the daemon goes on', async () => {
  const { sessions, SID, got, last } = setup();
  assert.equal(sessions.get(SID)!.runBang('echo \0x').ok, true);
  await until(() => last()?.bang?.running === false);
  assert.match(String(got.find((m) => m.t === 'toast')?.text), /couldn't start/);
  assert.equal(sessions.get(SID)!.runBang('echo again').ok, true, 'the next command runs');
  await until(() => last()?.bang?.running === false);
  sessions.stop();
});

// A terminal for the run (R5.13, 2026-11-26): pty.ts, one pseudo-terminal from start to end.
test('bang: runs in a terminal: stdin and stdout are TTYs, stderr apart, a typed line and an empty Enter reach it, CRLF normalised', async () => {
  const typed: string[] = [];
  const terms = new Terms({ tickMs: 5 });
  const r = await new Promise<BangRun>((resolve) => {
    new Bang({ id: ID, cmd: `[ -t 0 ] && echo tty0; [ -t 1 ] && echo tty1; echo err >&2; printf 'Name: '; read a; echo "got [$a]"; printf 'Press Enter: '; read b; echo "then [$b]"`, cwd: tmp(), shell: '/bin/sh', tickMs: 5, terms,
      onUpdate: (run) => {
        if (run.out.includes('Name: ') && !typed.length) { typed.push('demo'); assert.equal(terms.input(ID, 'demo\r'), true); }
        if (run.out.includes('Press Enter: ') && typed.length === 1) { typed.push(''); assert.equal(terms.input(ID, '\r'), true); }
      },
      onDone: (run) => resolve({ ...run }) });
  });
  assert.equal(r.exit, 0);
  assert.equal(r.err, 'err\n', 'stderr on its own pipe');
  assert.match(r.out, /^tty0\ntty1\n/);
  assert.match(r.out, /got \[demo\]\n/);
  assert.match(r.out, /then \[\]\n$/);
  assert.doesNotMatch(r.out, /\r/, 'the CRLF of the pty is LF');
  assert.equal(terms.input(ID, 'late'), false, 'nothing to type into once it ended');
  const raw = terms.get(ID)!.snapshot();
  assert.equal(raw.live, false);
  // each line on its own: stderr comes on its own pipe, so its red line can land between them
  assert.ok(/tty0\r\n/.test(raw.data) && /tty1\r\n/.test(raw.data), 'the terminal gets the raw stream, CRLF and all');
  assert.match(raw.data, /\x1b\[31merr\r\n\x1b\[39m/, 'stderr in red, its line ends as the terminal\'s');
});

test('bang: its terminal: Ctrl-C interrupts it, resize reaches it as SIGWINCH, escapes stay raw for the terminal and go from the plain text', async () => {
  const terms = new Terms({ tickMs: 5 });
  let sized = false, stopped = false;
  const r = await new Promise<BangRun>((resolve) => {
    new Bang({ id: ID, cmd: `trap 'stty size' WINCH; printf '\\033[32mready\\033[0m\\n'; while :; do sleep 0.05; done`, cwd: tmp(), shell: '/bin/sh', tickMs: 5, terms,
      onUpdate: (run) => {
        if (run.out.includes('ready') && !sized) { sized = true; assert.equal(terms.resize(ID, 123, 45), true); }
        if (run.out.includes('45 123') && !stopped) { stopped = true; terms.input(ID, '\x03'); }
      },
      onDone: (run) => resolve({ ...run }) });
  });
  assert.equal(r.exit, 130, '128 + SIGINT');
  assert.equal(r.interrupted, true, 'Ctrl-C typed in it reads as stopped by you');
  assert.match(r.out, /^ready\n/, 'no escapes in the plain text');
  assert.match(terms.get(ID)!.snapshot().data, /\x1b\[32mready\x1b\[0m/);
  assert.deepEqual(terms.size, { cols: 123, rows: 45 }, 'the next run starts at the size last given');
  const again = await run('stty size', { terms });
  assert.equal(again.run.out.trim(), '45 123');
});

test('bang: its stop ends a command that waits for Enter (TERM to its group)', async () => {
  let bang!: Bang;
  const done = new Promise<BangRun>((resolve) => {
    bang = new Bang({ id: ID, cmd: `printf 'Press Enter: '; read x; echo never`, cwd: tmp(), shell: '/bin/sh', tickMs: 5, onUpdate: () => {}, onDone: (r) => resolve({ ...r }) });
  });
  await new Promise((r) => setTimeout(r, 300));
  bang.kill();
  const r = await done;
  assert.equal(r.interrupted, true);
  assert.equal(r.exit, 143);
  assert.doesNotMatch(r.out, /never/);
});

// The waiting rule (pty.ts InputWatch, live run IN-1): a prompt-shaped last line and a quiet while; silence alone
// is only a hint. The shapes are those IN-1 ran; the counter-examples are its false positives of plain silence.
test('waits for input: the prompt shapes IN-1 saw, and the quiet lines that are no prompt', () => {
  for (const t of ['Password: ', 'Continue? [y/N] ', 'Project name? ', 'Enter the MFA code for demo: ', '> ', 'Signed in.\r\nPick one [1-2]: ',
    'Open the page and sign in.\nPress Enter when done\n', 'Delete 3 files (y/n)', 'Press any key to go on…']) assert.equal(looksLikePrompt(t), true, t);
  for (const t of ['', 'Building the bundle… ', '\rDownloading 30%', '[####      ] 41%', 'Waiting for the server on :4999\n', 'Randomized with seed 4012\n......',
    '6 examples, 0 failures\n', 'Total: \n']) assert.equal(looksLikePrompt(t), false, t);
});

test('waits for input: after the quiet time with a prompt open, cleared by output; quiet alone is a hint, never waiting', async () => {
  const seen: string[] = [];
  const w = new InputWatch({ promptMs: 40, hintMs: 120, onChange: (s) => seen.push(s.waiting ? 'waits' : s.quiet ? 'quiet' : 'runs') });
  w.take('out', 'Found 2 profiles.\r\n');
  w.take('err', 'Pick one [1-2]: '); // Python writes input()'s prompt to stderr: the stream written last counts
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(w.state.waiting, true);
  const at = w.state.waitedAt;
  assert.equal(typeof at, 'number');
  w.take('out', '1\r\nok\r\n');
  assert.equal(w.state.waiting, false, 'output again: no longer waiting');
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(w.state.waiting, false, 'a closed line is no prompt');
  assert.equal(w.state.quiet, true, 'a long quiet only hints');
  assert.equal(w.state.waitedAt, at, 'it keeps when it first waited');
  w.stop();
  assert.deepEqual(seen, ['waits', 'runs', 'quiet']);
});

test('bang: a run that prints a prompt and goes quiet waits for input, and an Enter typed in ends it', async () => {
  const seen: boolean[] = [];
  const terms = new Terms({ tickMs: 5 });
  const r = await new Promise<BangRun>((resolve) => {
    new Bang({ id: ID, cmd: 'printf "Press Enter when done… "; read x; echo "got $x"', cwd: tmp(), shell: '/bin/sh', tickMs: 5, promptMs: 60, hintMs: 5000, terms,
      onUpdate: (run) => { seen.push(run.waiting); if (run.waiting) terms.input(ID, '\r'); }, onDone: (run) => resolve({ ...run }) });
  });
  assert.equal(seen.includes(true), true);
  assert.equal(r.waiting, false, 'not once it ended');
  assert.match(r.out, /got/);
  assert.equal(typeof r.waitedAt, 'number');
  assert.equal(r.cardAt, r.waitedAt, 'waiting gives it its card at once');
});

// The card rule (runs.ts, R7.1): 3 s after the start, or as soon as it waits; none for a run over sooner.
test('card: 3 s after the start, at once when it waits, none for a run that ended sooner', () => {
  assert.equal(CARD_AFTER_MS, 3000);
  assert.equal(cardAt(1000, null), 4000, 'running: due at 3 s');
  assert.equal(cardAt(1000, 1200), null, '! open . ends in 0.2 s: no card, no Past line');
  assert.equal(cardAt(1000, 3999), null);
  assert.equal(cardAt(1000, 4000), 4000, 'lasted 3 s');
  assert.equal(cardAt(1000, null, 1500), 1500, 'waits at 0.5 s: its card then');
  assert.equal(cardAt(1000, 1800, 1500), 1500, 'waited, then ended at once: it had its card');
  assert.equal(cardAt(1000, 9000, 6000), 4000, 'waited after 3 s: the 3 s card stands');
  assert.equal(cardAt(null, null), null);
});

// 2026-12-01 (R8.2): your waiting command never makes the session need you; it reads what it would without it.
test('status: your waiting command is no fact of the session\'s status; a card of Claude\'s still needs you', () => {
  const facts = { pending: [], ask: null, interrupted: false, review: 0, driven: true };
  const st = sessionState({ status: 'busy', at: 0 }, facts);
  assert.deepEqual([st.light, st.word, st.mark, st.needsYou], ['green', 'Thinking', 'work', null]);
  assert.deepEqual([sessionState({ status: 'idle', at: 0 }, facts).light, sessionState({ status: 'idle', at: 0 }, facts).word], ['amber', 'Your turn']);
  assert.equal(sessionState({ status: 'waiting', at: 0 }, { ...facts, pending: ['permission'] }).needsYou, 'permission');
});

test('pty plainText: CRLF as LF, escapes out, a rewritten line as it ended', () => {
  assert.equal(plainText('a\r\nb\x1b[31mc\x1b[0m\r\nprog 10%\rprog 99%\r\n\x1b]0;title\x07d'), 'a\nbc\nprog 99%\nd');
  assert.equal(plainText('half\r'), 'half', 'a CR at the end waits for what comes');
});

test('terms: keys for a terminal that isn\'t there, or ended, are refused', () => {
  const terms = new Terms();
  assert.equal(terms.input('nope', 'x'), false);
  const t = terms.open('t1', { write: () => {}, resize: () => {} });
  assert.equal(terms.input('t1', 'x'), true);
  t.end();
  assert.equal(terms.input('t1', 'x'), false);
  assert.equal(terms.resize('t1', 80, 24), false);
});

test('bang format: the CLI tags, the exit and cut lines, and back', () => {
  assert.equal(bashInput('ls -la'), '<bash-input>ls -la</bash-input>');
  const text = bashOutput({ out: 'hi\n', err: 'err\n', cut: false, exit: 3 });
  assert.equal(text, '<bash-stdout>hi\n</bash-stdout><bash-stderr>err\nExit code 3</bash-stderr>');
  assert.deepEqual(parseBashOutput(text), { out: 'hi\n', err: 'err', cut: false, exit: 3 });
  assert.deepEqual(parseBashOutput('<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>'), { out: 'ok', err: '', cut: false, exit: null });
  const cut = bashOutput({ out: 'x', err: '', cut: true, exit: 0 });
  assert.equal(cut, '<bash-stdout>x</bash-stdout><bash-stderr>[Output cut at 30,000 characters]</bash-stderr>');
  assert.deepEqual(parseBashOutput(cut), { out: 'x', err: '', cut: true, exit: null });
  assert.equal(parseBashInput('<bash-input>echo a</bash-input>'), 'echo a');
  assert.equal(parseBashInput('echo a'), null);
  assert.equal(parseBashOutput('<bash-stdout>x'), null);
});

// A command you typed into (R5.13, 2026-12-01): one line in place of its output, in the record shape of any `!`.
test('bang format: the line for a command you typed into, and back as `typed`, in one record with the command', () => {
  const at = 1_000_000, cmd = 'bin/console --env=demo `id`';
  const text = bashNote({ cmd, at, end: at + 4 * 3600_000 });
  assert.equal(text, '<bash-input>bin/console --env=demo `id`</bash-input>\n<bash-stdout>The user ran `bin/console --env=demo `id`` interactively for 4h 0m; it has ended.</bash-stdout><bash-stderr></bash-stderr>');
  assert.deepEqual(splitBash(text), { runs: [{ cmd, out: { out: '', err: '', cut: false, exit: null, typed: '4h 0m' } }], rest: '' });
  assert.equal(typedLine('psql', 22_000), 'The user ran `psql` interactively for 22s; it has ended.');
  assert.deepEqual([took(400), took(90_000), took(3_720_000)], ['1s', '2m', '1h 2m']);
  const stopped = bashNote({ cmd: 'sleep 30', at, end: at + 5000, interrupted: true });
  assert.match(stopped, /<bash-stdout>The user ran `sleep 30` interactively for 5s; they stopped it\.<\/bash-stdout>/);
  assert.deepEqual(splitBash(stopped)?.runs[0].out, { out: '', err: '', cut: false, exit: null, interrupted: true, typed: '5s' });
  assert.equal(parseBashOutput('<bash-stdout>The user ran `x` interactively for 2m; it has ended.</bash-stdout><bash-stderr>boom</bash-stderr>')?.typed, undefined, 'only with nothing on stderr');
});

test('transcript: the CLI records of bash mode make one bang item, no prompt and no turn', () => {
  const t = new Transcript({ home: '/Users/fixture' });
  const ts = '2026-11-24T10:00:00.000Z';
  t.pushAll([
    { type: 'user', uuid: 'b-u1', timestamp: ts, message: { role: 'user', content: '<bash-input>echo made-up</bash-input>' } },
    { type: 'user', uuid: 'b-u2', parentUuid: 'b-u1', timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: '<bash-stdout>made-up\n</bash-stdout><bash-stderr>warn\nExit code 2</bash-stderr>' }] } },
  ]);
  assert.deepEqual(t.items.map((i) => [i.id, i.k]), [['b-u1', 'bang']]);
  const it = t.get('b-u1');
  assert.equal(it?.cmd, 'echo made-up');
  assert.deepEqual(it?.sh, { out: 'made-up\n', err: 'warn', cut: false, exit: 2 });
  assert.equal(t.turnRunning(Date.parse(ts) + 1000, 60_000), false, 'bash mode starts no turn');
});

// The CLI joins the shouldQuery:false messages it holds into one record (docs/Claude Code transcripts.md,
// "Bash mode records"): the shape seen live, on invented text.
const ts0 = '2026-11-24T10:00:00.000Z', ts1 = '2026-11-24T10:01:00.000Z', ts2 = '2026-11-24T10:02:00.000Z';
const joined = (uuid: string, ts: string, content: string, merged: string[] = ['m-2']) =>
  ({ type: 'user', uuid, timestamp: ts, queueTranscriptOnly: true, mergedSendUuids: merged, promptSource: 'sdk', permissionMode: 'default', message: { role: 'user', content } });
const shape = (t: Transcript) => t.items.map((i) => [i.id, i.k, i.k === 'bang' ? i.cmd : i.text]);

test('splitBash: one record holds a command and its output, several commands, or the prompt after them', () => {
  assert.deepEqual(splitBash('<bash-input>open demo.html</bash-input>\n<bash-stdout></bash-stdout><bash-stderr></bash-stderr>'),
    { runs: [{ cmd: 'open demo.html', out: { out: '', err: '', cut: false, exit: null } }], rest: '' });
  assert.deepEqual(splitBash('<bash-input>a</bash-input>\n<bash-stdout>1\n</bash-stdout><bash-stderr>Exit code 1</bash-stderr>\n<bash-input>b</bash-input>\n<bash-stdout>2</bash-stdout><bash-stderr></bash-stderr>\nWhat now?'),
    { runs: [{ cmd: 'a', out: { out: '1\n', err: '', cut: false, exit: 1 } }, { cmd: 'b', out: { out: '2', err: '', cut: false, exit: null } }], rest: 'What now?' });
  assert.deepEqual(splitBash('<bash-input>ls</bash-input>'), { runs: [{ cmd: 'ls', out: null }], rest: '' });
  assert.deepEqual(splitBash('<bash-input>cat x</bash-input>\n<bash-stdout>a</bash-stdout>b</bash-stdout><bash-stderr></bash-stderr>'),
    { runs: [{ cmd: 'cat x', out: { out: 'a</bash-stdout>b', err: '', cut: false, exit: null } }], rest: '' }, 'an output holding the tag text is read whole');
  assert.equal(splitBash('Tidy the notes.'), null);
});

test('transcript: a command and its output in one record land as one bang item, in place', () => {
  const t = new Transcript({ home: '/Users/fixture' });
  t.pushAll([
    { type: 'user', uuid: 'p-1', timestamp: ts0, message: { role: 'user', content: 'Draft the notes.' } },
    { type: 'assistant', uuid: 'a-1', timestamp: ts0, message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'Drafted.' }] } },
    joined('b-1', ts1, '<bash-input>open demo.html</bash-input>\n<bash-stdout></bash-stdout><bash-stderr></bash-stderr>'),
    { type: 'user', uuid: 'p-2', timestamp: ts2, message: { role: 'user', content: 'Now the summary.' } },
  ]);
  assert.deepEqual(shape(t), [['p-1', 'you', 'Draft the notes.'], ['a-1:0', 'claude', 'Drafted.'], ['b-1', 'bang', 'open demo.html'], ['p-2', 'you', 'Now the summary.']]);
  assert.deepEqual(t.get('b-1')?.sh, { out: '', err: '', cut: false, exit: null });
});

test('transcript: two commands in a row, one with stdout, and the next prompt in the same record', () => {
  const t = new Transcript({ home: '/Users/fixture' });
  t.pushAll([joined('r-1', ts1, '<bash-input>echo one</bash-input>\n<bash-stdout>one\n</bash-stdout><bash-stderr></bash-stderr>\n<bash-input>false</bash-input>\n<bash-stdout></bash-stdout><bash-stderr>Exit code 1</bash-stderr>\nWhat did they print?', ['m-2', 'm-3', 'm-4'])]);
  assert.deepEqual(shape(t), [['r-1:bang0', 'bang', 'echo one'], ['r-1:bang1', 'bang', 'false'], ['r-1', 'you', 'What did they print?']]);
  assert.equal(t.get('r-1:bang0')?.sh?.out, 'one\n');
  assert.equal(t.get('r-1:bang1')?.sh?.exit, 1);
});

test('transcript: a command a running turn takes in comes as two queued_command attachments: one bang item, no queued prompt', () => {
  const t = new Transcript({ home: '/Users/fixture' });
  const queued = (uuid: string, prompt: string) => ({ type: 'attachment', uuid, timestamp: ts1, attachment: { type: 'queued_command', prompt, source_uuid: uuid, delivery_id: 'd-' + uuid, commandMode: 'prompt', timestamp: ts1 } });
  t.pushAll([
    { type: 'user', uuid: 'p-1', timestamp: ts0, message: { role: 'user', content: 'Draft the notes.' } },
    { type: 'assistant', uuid: 'a-1', timestamp: ts0, message: { id: 'msg-1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/tmp/x' } }] } },
    { type: 'user', uuid: 'r-1', timestamp: ts1, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'x' }] } },
    queued('q-1', '<bash-input>open demo.png</bash-input>'),
    queued('q-2', '<bash-stdout></bash-stdout><bash-stderr></bash-stderr>'),
    { type: 'assistant', uuid: 'a-2', timestamp: ts2, message: { id: 'msg-2', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
  ]);
  assert.deepEqual(t.items.filter((i) => i.k === 'you' || i.k === 'bang').map((i) => [i.id, i.k, i.queued]), [['p-1', 'you', undefined], ['q-1', 'bang', true]]);
  assert.deepEqual(t.get('q-1')?.sh, { out: '', err: '', cut: false, exit: null });
  const ids = t.items.map((i) => i.id);
  assert.ok(ids.indexOf('q-1') < ids.indexOf('a-2:0'), 'in place, before the reply after it');
});

// R5.13, 2026-11-27: Synopia's `!` command end is one querying message, so the CLI writes it as a prompt
// (no queueTranscriptOnly) when idle, and as one queued_command holding both during a turn (perf/bang-turn.mjs).
test('transcript: a command sent as a turn opens it (the turn\'s time is its), and one a turn takes in is queued', () => {
  const t = new Transcript({ home: '/Users/fixture' });
  t.pushAll([
    { type: 'user', uuid: 'b-1', timestamp: ts0, promptSource: 'sdk', message: { role: 'user', content: '<bash-input>make fixture</bash-input>\n<bash-stdout>built\n</bash-stdout><bash-stderr></bash-stderr>' } },
    { type: 'assistant', uuid: 'a-1', timestamp: ts1, message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'It built.' }] } },
    { type: 'system', subtype: 'turn_duration', durationMs: 4000, timestamp: ts1 },
    { type: 'user', uuid: 'p-2', timestamp: ts1, message: { role: 'user', content: 'Now test it.' } },
    { type: 'attachment', uuid: 'q-2', timestamp: ts2, attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 'b-2', delivery_id: 'd-2', timestamp: ts2,
      prompt: '<bash-input>ls out</bash-input>\n<bash-stdout>app\n</bash-stdout><bash-stderr></bash-stderr>' } },
  ]);
  assert.deepEqual(t.items.filter((i) => i.k === 'you' || i.k === 'bang').map((i) => [i.id, i.k, i.queued ?? false, i.workedMs]), [['b-1', 'bang', false, 4000], ['p-2', 'you', false, undefined], ['q-2', 'bang', true, undefined]]);
  assert.equal(t.get('q-2')?.sh?.out, 'app\n');
});

// ---------- the delivery: one message in the CLI's format that starts a turn (R5.13, 2026-11-27) ----------
function setup(terms?: Terms) {
  const root = tmp();
  const claudeDir = path.join(root, 'claude');
  const cwd = path.join(root, 'scratch');
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const got: { t: string; [k: string]: unknown }[] = [];
  const c: Client = { send: (m) => got.push(JSON.parse(JSON.stringify(m))), close: () => {} };
  const store = openStore(path.join(root, 'state'), { minIntervalMs: 0 });
  const SID = '0c0c0c0c-1111-4222-8333-444444444444';
  store.state.open.push({ id: SID, cwd, openedAt: 1, closedAt: null });
  const transcripts = new Transcripts({ claudeDir, home: root, pollMs: 0, watch: false });
  const publisher = new Publisher({ transcripts, clients: () => new Set([c]), home: root, recheckMs: 0 });
  const inputs: SDKUserMessage[] = [];
  const q = fakeQuery({ onInput: (_, m) => { inputs.push(m); } });
  const sessions = new Sessions({ store, transcripts, publisher, sdk: q.sdk, home: root, ...(terms ? { terms } : {}) });
  sessions.start();
  const last = () => [...got].reverse().find((m) => m.t === 'session' && m.id === SID) as { state: { status: string }; bang: (BangRun & { landed?: string }) | null } | undefined;
  return { sessions, SID, cwd, inputs, q, got, last, transcripts, claudeDir };
}
const until = async (fn: () => boolean, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

test('delivery: the command and its output go as one client_composed message that starts a turn', async () => {
  const { sessions, SID, inputs, q, last, got } = setup();
  const r = sessions.get(SID)!.runBang('echo hi; echo err >&2; exit 3', ID);
  assert.equal(r.ok, true);
  assert.equal(last()?.bang?.running, true, 'the page sees it running');
  await until(() => inputs.length === 1);
  assert.deepEqual(inputs.map((m) => [m.message.content, m.shouldQuery, m.client_composed, m.parent_tool_use_id]), [
    ['<bash-input>echo hi; echo err >&2; exit 3</bash-input>\n<bash-stdout>hi\n</bash-stdout><bash-stderr>err\nExit code 3</bash-stderr>', undefined, true, null],
  ]);
  assert.equal(inputs[0].uuid, ID, 'the record carries the run id, so it lands in place');
  assert.deepEqual({ ...last()?.bang, at: 0, end: 0 }, { id: ID, cmd: 'echo hi; echo err >&2; exit 3', out: 'hi\n', err: 'err\n', cut: false, running: false, exit: 3, interrupted: false, at: 0, end: 0, waiting: false, quiet: false, waitedAt: null, cardAt: null, typed: false });
  // Claude's turn runs: the session works, with nothing queued, and no message band of its own.
  emit(q.calls[0], { type: 'system', subtype: 'init', session_id: SID });
  await until(() => last()?.state.status === 'busy');
  assert.equal((last()?.state as { detail?: { queued?: number } }).detail?.queued, undefined);
  assert.ok(!got.some((m) => JSON.stringify(m).includes('"outbox":[{')), 'no queued message shows for it');
  sessions.stop();
});

test('delivery: one that ends during a turn is queued as your message is; an interrupt that cancels it still gives it to Claude, with no turn', async () => {
  const { sessions, SID, inputs, q, last, got } = setup();
  assert.equal(sessions.get(SID)!.send('Build the fixture.').ok, true);
  await until(() => inputs.length === 1);
  emit(q.calls[0], { type: 'system', subtype: 'init', session_id: SID, capabilities: ['interrupt_cancel_queued_v1'] });
  await until(() => last()?.state.status === 'busy');
  assert.equal(sessions.get(SID)!.runBang('echo ok', ID).ok, true);
  await until(() => inputs.length === 2);
  assert.equal(inputs[1].client_composed, true);
  assert.equal(inputs[1].shouldQuery, undefined);
  await until(() => (last()?.state as { detail?: { queued?: number } }).detail?.queued === 1);
  // Esc, Esc: the CLI cancels it; it doesn't go back to the box, it goes in as context
  q.calls[0].reply = { still_queued: [], cancelled: [ID] };
  await sessions.get(SID)!.interrupt();
  await until(() => inputs.length === 3);
  assert.equal(inputs[2].shouldQuery, false);
  assert.equal(inputs[2].message.content, inputs[1].message.content);
  assert.notEqual(inputs[2].uuid, ID);
  assert.ok(!got.some((m) => m.t === 'restore'), 'nothing goes back to the message box');
  sessions.stop();
});

test('delivery: the shown run lands as the item of the prompt record the CLI writes for it, and leaves the end of the log', async () => {
  const { sessions, SID, cwd, inputs, last, transcripts, claudeDir } = setup();
  assert.equal(sessions.get(SID)!.runBang('echo hi', ID).ok, true);
  await until(() => inputs.length === 1 && last()?.bang?.running === false);
  const dir = path.join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(dir, `${SID}.jsonl`), [
    { type: 'user', uuid: ID, timestamp: at, sessionId: SID, cwd, promptSource: 'sdk', message: { role: 'user', content: inputs[0].message.content } },
    { type: 'assistant', uuid: 'a-reply', timestamp: at, sessionId: SID, cwd, message: { id: 'msg-r', role: 'assistant', content: [{ type: 'text', text: 'It printed hi.' }] } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  transcripts.poll();
  try { await until(() => last()?.bang?.landed === ID); } finally { sessions.stop(); }
  const items = transcripts.get(SID)!.items;
  assert.deepEqual(items.map((i) => [i.id, i.k]), [[ID, 'bang'], ['a-reply:0', 'claude']], 'one row for it, then Claude\'s reply');
  assert.equal(items[0].sh?.out, 'hi\n');
});

test('delivery: one command at a time, Esc, Esc in its shell view ends it (not in the main view), not in a session a terminal holds', async () => {
  const { sessions, SID, inputs, last } = setup();
  assert.equal(sessions.get(SID)!.runBang('sleep 30').ok, true);
  const second = sessions.get(SID)!.runBang('echo again');
  assert.equal(second.ok, false);
  assert.match((second as { error: string }).error, /still running/);
  await sessions.get(SID)!.interrupt();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(last()?.bang?.running, true, 'Esc, Esc in the main view stops only the turn');
  assert.equal(sessions.get(SID)!.stopBang('another id').ok, false);
  assert.equal(sessions.get(SID)!.stopBang(String(last()?.bang?.id)).ok, true);
  await until(() => last()?.bang?.running === false);
  assert.equal(last()?.bang?.interrupted, true);
  assert.equal(last()?.bang?.exit, 143);
  await until(() => inputs.length === 1);
  assert.match(String(inputs[0].message.content), /<bash-stderr>Interrupted by the user, exit code 143<\/bash-stderr>$/);
  assert.deepEqual(splitBash(String(inputs[0].message.content))?.runs[0].out, { out: '', err: '', cut: false, exit: 143, interrupted: true });
  assert.equal(sessions.get(SID)!.runBang('  ').ok, false);
  sessions.stop();
});

// ---------- a command you typed into is yours (R5.13, 2026-12-01): its end wakes no one ----------
const ID2 = '0d0d0d0d-1111-4222-8333-444444444444';
const READS = `printf 'Name: '; read n; echo "hello [$n]"`;
const typeWhenAsked = (terms: Terms, last: () => { bang: BangRun | null } | undefined) => until(() => /Name: /.test(last()?.bang?.out ?? '')).then(() => assert.equal(terms.input(ID, 'demo\r'), true));

test('typed into: its end starts no turn; Claude gets one line as context in its place, and a command not typed into still wakes Claude', async () => {
  const terms = new Terms({ tickMs: 5 });
  const { sessions, SID, inputs, q, last } = setup(terms);
  assert.equal(sessions.get(SID)!.runBang(READS, ID).ok, true);
  await typeWhenAsked(terms, last);
  await until(() => last()?.bang?.running === false && inputs.length === 1);
  assert.equal(last()?.bang?.typed, true);
  assert.match(String(last()?.bang?.out), /hello \[demo\]/, 'the run keeps its output for the shell view');
  assert.equal(inputs[0].shouldQuery, false, 'no turn');
  assert.equal(inputs[0].client_composed, undefined);
  assert.equal(inputs[0].uuid, ID);
  assert.match(String(inputs[0].message.content), /^<bash-input>printf 'Name: '; read n; echo "hello \[\$n\]"<\/bash-input>\n<bash-stdout>The user ran `printf 'Name: '; read n; echo "hello \[\$n\]"` interactively for \d+s; it has ended\.<\/bash-stdout><bash-stderr><\/bash-stderr>$/);
  assert.doesNotMatch(String(inputs[0].message.content), /hello \[demo\]/, 'none of its output');
  emit(q.calls[0], { type: 'system', subtype: 'init', session_id: SID });
  await new Promise((r) => setTimeout(r, 50));
  assert.notEqual(last()?.state.status, 'busy', 'the session does not work for it');
  // one you never typed into: its end wakes Claude with its output, as before
  assert.equal(sessions.get(SID)!.runBang('echo plain', ID2).ok, true);
  await until(() => inputs.length === 2);
  assert.equal(inputs[1].client_composed, true);
  assert.equal(inputs[1].shouldQuery, undefined);
  assert.equal(inputs[1].message.content, '<bash-input>echo plain</bash-input>\n<bash-stdout>plain\n</bash-stdout><bash-stderr></bash-stderr>');
  sessions.stop();
});

test('typed into: one that ends during a turn waits for the turn\'s end, never into the running turn', async () => {
  const terms = new Terms({ tickMs: 5 });
  const { sessions, SID, inputs, q, last } = setup(terms);
  assert.equal(sessions.get(SID)!.send('Build the fixture.').ok, true);
  await until(() => inputs.length === 1);
  emit(q.calls[0], { type: 'system', subtype: 'init', session_id: SID });
  await until(() => last()?.state.status === 'busy');
  assert.equal(sessions.get(SID)!.runBang(READS, ID).ok, true);
  await typeWhenAsked(terms, last);
  await until(() => last()?.bang?.running === false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(inputs.length, 1, 'nothing goes into the running turn');
  assert.equal((last()?.state as { detail?: { queued?: number } }).detail?.queued, undefined, 'nothing queued');
  emit(q.calls[0], { type: 'result', subtype: 'success', is_error: false, result: 'Built.' });
  await until(() => inputs.length === 2);
  assert.equal(inputs[1].shouldQuery, false);
  assert.match(String(inputs[1].message.content), /interactively for \d+s; it has ended\./);
  sessions.stop();
});

test('typed into: the line kept during a turn goes before your next message, if that comes first', async () => {
  const terms = new Terms({ tickMs: 5 });
  const { sessions, SID, inputs, q, last } = setup(terms);
  assert.equal(sessions.get(SID)!.send('Build the fixture.').ok, true);
  await until(() => inputs.length === 1);
  emit(q.calls[0], { type: 'system', subtype: 'init', session_id: SID });
  await until(() => last()?.state.status === 'busy');
  assert.equal(sessions.get(SID)!.runBang(READS, ID).ok, true);
  await typeWhenAsked(terms, last);
  await until(() => last()?.bang?.running === false);
  assert.equal(sessions.get(SID)!.send('And the docs.').ok, true);
  await until(() => inputs.length === 3);
  assert.deepEqual(inputs.slice(1).map((m) => [m.shouldQuery, /interactively/.test(String(m.message.content))]), [[false, true], [undefined, false]]);
  sessions.stop();
});

test('transcript: the record of a command you typed into is one quiet bang item, `typed`, with no turn', () => {
  const t = new Transcript({ home: '/Users/fixture' });
  const ts = '2026-12-01T10:00:00.000Z';
  t.pushAll([joined('t-1', ts, bashNote({ cmd: 'bin/console', at: 0, end: 4 * 3600_000 }), [])]);
  assert.deepEqual(t.items.map((i) => [i.id, i.k, i.cmd]), [['t-1', 'bang', 'bin/console']]);
  assert.deepEqual(t.get('t-1')?.sh, { out: '', err: '', cut: false, exit: null, typed: '4h 0m' });
  assert.equal(t.turnRunning(Date.parse(ts) + 1000, 60_000), false, 'it starts no turn');
});
