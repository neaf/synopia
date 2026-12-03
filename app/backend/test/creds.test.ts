import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Creds, guessCommand, gitTop, runFolder, scriptOf, screenText, AGAIN_MS } from '../src/creds.ts';
import type { CredsFrame } from '../src/creds.ts';
import type { PtyEnd, PtyStart } from '../src/pty.ts';
import { shellPty } from '../src/pty.ts';
import { Terms } from '../src/terms.ts';

const HOME = '/home/u';

// A fake pty: each start is recorded; the test prints into it and ends it. The machine's one command is
// `saved.command`; a command under /repo runs from /repo (its script's repo), any other from the home folder.
function harness(command = '', prefill = '') {
  const runs: { command: string; cwd: string; typed: string[]; print: (s: string) => void; end: (e: PtyEnd) => void }[] = [];
  const start: PtyStart = (command, o) => {
    let end!: (e: PtyEnd) => void;
    const done = new Promise<PtyEnd>((r) => { end = r; });
    const run = { command, cwd: o.cwd, typed: [] as string[], print: o.onData, end };
    runs.push(run);
    return { write: (t) => run.typed.push(t), resize: () => {}, stop: () => end({ code: null, timedOut: false, killed: true }), group: () => null, done };
  };
  const frames: CredsFrame[] = [];
  const refreshing: [string[], boolean][] = [];
  const refreshed: string[][] = [];
  const asked: string[] = [];
  const saved = { command };
  let clock = 1_000_000, saves = 0;
  const terms = new Terms({ tickMs: 0 });
  const c = new Creds({
    start, terms, command: () => saved.command, setCommand: (cmd) => { saved.command = cmd; saves++; },
    prefill: async (cwd) => { asked.push(cwd); return prefill; },
    runDir: async (cmd) => (cmd.startsWith('/repo/') ? '/repo' : HOME),
    send: (f) => frames.push(f), refreshing: (sids, on) => refreshing.push([sids, on]),
    // the sessions' sign-in clears: their status says so (session.ts onSignedOut)
    refreshed: (sids) => { refreshed.push(sids); for (const sid of sids) void c.signedOut(sid, '/repo', false); },
    now: () => clock,
  });
  const tick = () => new Promise((r) => setImmediate(r));
  return { c, terms, runs, frames, refreshing, refreshed, asked, saved, saves: () => saves, tick, move: (ms: number) => { clock += ms; } };
}

test('creds: the saved command runs on an expiry from its script\'s repo, its output is shown live, its terminal takes keys, exit 0 clears it', async () => {
  const h = harness('/repo/bin/aws-login');
  await h.c.signedOut('s1', '/elsewhere/app', true);
  assert.equal(h.runs.length, 1);
  assert.deepEqual([h.runs[0].command, h.runs[0].cwd], ['/repo/bin/aws-login', '/repo'], 'from the script\'s repo, not the session\'s folder');
  assert.deepEqual(h.refreshing.at(-1), [['s1'], true]);
  h.runs[0].print('Code: \x1b[1mABCD-1234\x1b[0m\r\nPress Enter: ');
  assert.deepEqual([h.frames.at(-1)?.output, h.frames.at(-1)?.phase, h.frames.at(-1)?.root], ['Code: ABCD-1234\nPress Enter: ', 'running', '/repo']);
  assert.equal(h.terms.input('creds:/repo', 'yes\r'), true, 'its terminal (terms.ts) by the id the page shows it under');
  assert.deepEqual(h.runs[0].typed, ['yes\r']);
  assert.match(h.terms.get('creds:/repo')!.snapshot().data, /\x1b\[1mABCD-1234/, 'the terminal gets the raw stream');
  h.runs[0].end({ code: 0, timedOut: false, killed: false });
  await h.tick();
  assert.deepEqual(h.refreshed, [['s1']]);
  assert.deepEqual(h.refreshing.at(-1), [['s1'], false]);
  assert.equal(h.frames.at(-1)?.phase, 'idle', 'nothing left to show');
  assert.equal(h.frames.at(-1)?.output, '');
});

test('creds: sessions in different folders share the one run; every one of them is refreshed', async () => {
  const h = harness('aws sso login --profile dev');
  await h.c.signedOut('s1', '/work/alpha', true);
  await h.c.signedOut('s2', '/work/beta', true);
  await h.c.signedOut('s3', '/work/alpha/sub', true);
  assert.equal(h.runs.length, 1, 'one run for the machine');
  assert.equal(h.runs[0].cwd, HOME, 'a command with no script path runs from the home folder');
  assert.deepEqual(h.refreshing.at(-1), [['s3'], true]);
  assert.deepEqual(h.frames.at(-1)?.sids, ['s1', 's2', 's3']);
  assert.equal(h.c.frames().length, 1);
  h.runs[0].end({ code: 0, timedOut: false, killed: false });
  await h.tick();
  assert.deepEqual(h.refreshed, [['s1', 's2', 's3']]);
  assert.deepEqual(h.c.frames(), []);
});

test('creds: a failure shows the editable line with the command and the sentence; it waits for Save', async () => {
  const h = harness('/repo/bin/aws-login');
  await h.c.signedOut('s1', '/repo', true);
  h.runs[0].print('Error: no such profile\r\n');
  h.runs[0].end({ code: 1, timedOut: false, killed: false });
  await h.tick();
  const f = h.frames.at(-1);
  assert.deepEqual([f?.phase, f?.command, f?.error, f?.output], ['failed', '/repo/bin/aws-login', 'The refresh command ended with exit code 1: Error: no such profile.', '']);
  await h.c.signedOut('s2', '/other', true);
  assert.equal(h.runs.length, 1, 'no run again on its own, from any folder');
  assert.deepEqual(h.frames.at(-1)?.sids, ['s1', 's2']);
  assert.deepEqual(await h.c.save('s2', 'aws sso login --profile dev'), { ok: true });
  assert.equal(h.saved.command, 'aws sso login --profile dev');
  assert.equal(h.runs.length, 2, 'Save runs it at once');
  assert.deepEqual([h.runs[1].command, h.runs[1].cwd, h.frames.at(-1)?.root], ['aws sso login --profile dev', HOME, HOME]);
  assert.deepEqual(await h.c.save('s1', 'other'), { ok: false, error: 'The refresh command is still running.' });
});

test('creds: no command saved asks with the guess for that session; Save sets the one command and runs it; saving it empty clears it', async () => {
  const h = harness('', '/repo/bin/aws-login');
  await h.c.signedOut('s1', '/repo/app', true);
  await h.c.signedOut('s2', '/other', true);
  assert.equal(h.runs.length, 0);
  assert.deepEqual(h.asked, ['/repo/app'], 'guessed once, for the first session that asks');
  assert.deepEqual([h.frames.at(-1)?.phase, h.frames.at(-1)?.command, h.frames.at(-1)?.sids], ['ask', '/repo/bin/aws-login', ['s1', 's2']]);
  await h.c.save('s2', '  /repo/bin/aws-login ');
  assert.deepEqual([h.saved.command, h.saves(), h.runs.length, h.runs[0].cwd], ['/repo/bin/aws-login', 1, 1, '/repo']);
  h.runs[0].end({ code: 0, timedOut: false, killed: false });
  await h.tick();
  assert.deepEqual(h.refreshed, [['s1', 's2']]);
  await h.c.save('s1', '');
  assert.equal(h.saved.command, '');
  assert.deepEqual([h.frames.at(-1)?.phase, h.frames.at(-1)?.command], ['ask', '']);
});

test('creds: an expiry right after a refresh that succeeded doesn\'t run it again (no loop); Cancel stops a run', async () => {
  const h = harness('bin/aws-login');
  await h.c.signedOut('s1', '/repo', true);
  h.runs[0].end({ code: 0, timedOut: false, killed: false });
  await h.tick();
  await h.c.signedOut('s2', '/other', true);
  assert.equal(h.runs.length, 1);
  assert.deepEqual([h.frames.at(-1)?.phase, h.frames.at(-1)?.error], ['failed', 'The refresh command succeeded, but the credentials still fail.']);
  await h.c.signedOut('s2', '/other', false);
  h.move(AGAIN_MS);
  await h.c.signedOut('s1', '/repo', true);
  assert.equal(h.runs.length, 2, 'a later expiry runs it');
  assert.deepEqual(h.c.cancel('s2'), { ok: false, error: 'No refresh command is running.' }, 'not for a session that doesn\'t wait on it');
  assert.deepEqual(h.c.cancel('s1'), { ok: true });
  await h.tick();
  assert.deepEqual([h.frames.at(-1)?.phase, h.frames.at(-1)?.error], ['failed', 'The refresh command was stopped.']);
  assert.equal(h.terms.input(`creds:${HOME}`, 'x'), false, 'nothing to type into once it ended');
});

test('creds: the guess is the user\'s awsAuthRefresh, then the repo\'s executable bin/aws-login by its absolute path, then empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-creds-'));
  try {
    fs.mkdirSync(path.join(dir, '.git'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(path.join(dir, 'app'));
    const home = path.join(dir, 'home');
    const none = async () => '';
    const app = path.join(dir, 'app');
    assert.equal(await guessCommand(app, home, none), '', 'nothing there');
    fs.writeFileSync(path.join(dir, 'bin/aws-login'), '#!/bin/sh\n', { mode: 0o644 });
    assert.equal(await guessCommand(app, home, none), '', 'not executable');
    fs.chmodSync(path.join(dir, 'bin/aws-login'), 0o755);
    assert.equal(await guessCommand(app, home, none), path.join(dir, 'bin/aws-login'));
    const read: string[] = [];
    assert.equal(await guessCommand(app, home, async (cwd) => { read.push(cwd); return 'aws-refresh'; }), 'aws-refresh', 'the setting first');
    assert.deepEqual(read, [home], 'the setting the CLI would use, read from the home folder');
    assert.equal(await gitTop(app), dir);
    assert.equal(screenText('a\rb\r\nc\x1b]0;title\x07d^D'), 'b\ncd');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('creds: the command runs from the home folder, or from the git top level of the absolute script it starts with', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-creds-'));
  try {
    const repo = path.join(dir, 'tools repo'), home = path.join(dir, 'home');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'bin'));
    fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'bin/login'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'bin/login'), '#!/bin/sh\n', { mode: 0o755 });
    const script = path.join(repo, 'bin/login');
    assert.equal(await runFolder(`'${script}' --profile dev`, home), repo, 'quoted, with arguments');
    assert.equal(await runFolder(`"${script}"`, home), repo);
    assert.equal(await runFolder('aws-refresh', home), home, 'a command on PATH');
    assert.equal(await runFolder('bin/login', home), home, 'a relative path runs from the home folder');
    assert.equal(await runFolder('~/bin/login', home), home, 'a script outside any repo');
    assert.equal(await runFolder(path.join(repo, 'bin/missing'), home), home, 'no such file');
    assert.equal(await runFolder(path.join(repo, 'bin'), home), home, 'a folder, not a script');
    assert.equal(scriptOf('~/bin/login -x', home), path.join(home, 'bin/login'));
    assert.equal(scriptOf('  ', home), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pty: one pseudo-terminal for the whole run: stdin is a TTY, a typed line reaches it, the exit code comes back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synopia-pty-'));
  try {
    fs.writeFileSync(path.join(dir, 'login.sh'), '#!/bin/sh\n[ -t 0 ] && echo tty\necho "Code: ABCD-1234"\nprintf "Press Enter: "\nread line\necho "got $line"\nexit 3\n', { mode: 0o755 });
    let out = '';
    const run = shellPty('./login.sh', { cwd: dir, shell: '/bin/sh', timeoutMs: 10_000, onData: (t) => { out += t; if (out.includes('Press Enter') && !out.includes('typed')) { out += '(typed)'; run.write('yes\n'); } } });
    const end = await run.done;
    assert.equal(end.code, 3);
    assert.match(out, /tty\r?\nCode: ABCD-1234/);
    assert.match(out, /got yes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
