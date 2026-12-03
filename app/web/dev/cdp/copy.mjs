// The copy button on a reply's code blocks (R5.10, 2026-12-01), on an invented reply with a `!` command, in light
// and dark. Checks: no button until the block is hovered, then one at its top right that moves no text; Tab reaches
// it; a click puts the block's exact text on the clipboard (a stubbed navigator.clipboard.writeText: the headless
// shell's real clipboard is not the Mac's), with the `!` kept and no trailing newline; the check mark shows still,
// then the copy icon is back at 1.5 s, on a fake clock of the page's timers; your own prompt's code block has no button.
// usage: run.sh copy (or node copy.mjs <url> <state-dir>). Writes copy-<theme>.png.
import path from 'node:path';
import { shot } from './helpers.mjs';
import { connect } from './cdp.mjs';

const [url, stateDir] = process.argv.slice(2);
const CMD = '! wt remove ../demo-worktree-for-the-checkout-page --force && git branch -D demo/checkout-page-copy';
const TEXT = `Remove the worktree with:\n\n\`\`\`\n${CMD}\n\`\`\`\n\nThen check nothing is left:\n\n\`\`\`sh\ngit worktree list\ngit branch --list 'demo/*'\n\`\`\``;

const c = await connect();
const { ev, check, until } = c;
await c.cdp('Emulation.setDeviceMetricsOverride', { width: 1300, height: 900, deviceScaleFactor: 2, mobile: false });
await c.load(url + '#11111111', `__synopia.current()?.startsWith('11111111')`);
await ev(`(() => { const s = __synopia.cur(); __synopia.inject({ t: 'items', sid: s.id, agent: null, total: s.total + 2, upsert: [
  { id: 'cp-you', k: 'you', ts: new Date().toISOString(), text: 'What do I run?\\n\\n\`\`\`\\nwt list\\n\`\`\`' },
  { id: 'cp-1', k: 'claude', ts: new Date().toISOString(), text: ${JSON.stringify(TEXT)} }] }); })()`);
check('the reply renders two code blocks, each with a copy button', await until(`document.querySelectorAll('[data-key="cp-1"] .md pre > button.copy[title="Copy"]').length === 2`));
check('your own prompt\'s code block has no copy button', await ev(`(() => { const p = document.querySelector('[data-key="you:cp-you"] pre'); return !!p && !p.querySelector('.copy'); })()`));
await ev('document.fonts.ready.then(() => true)');
await ev(`(() => { window.__copied = []; navigator.clipboard.writeText = t => { window.__copied.push(t); return Promise.resolve(); }; return true; })()`);
await ev(`document.querySelector('[data-key="cp-1"]').scrollIntoView({ block: 'center' })`);

const PRE = `document.querySelector('[data-key="cp-1"] .md pre')`;
const B = `${PRE}.querySelector('.copy')`;
const state = () => ev(`(() => { const p = ${PRE}, b = ${B}, pr = p.getBoundingClientRect(), br = b.getBoundingClientRect(), cs = getComputedStyle(b);
  const r = document.createRange(); r.selectNodeContents(p.querySelector('code')); const t = r.getClientRects()[0];
  return { op: +cs.opacity, top: br.top - pr.top, right: pr.right - br.right, w: br.width, h: br.height, text: [t.left, t.top], border: cs.borderTopWidth,
    color: cs.color, done: b.classList.contains('done'), icon: getComputedStyle(b.querySelector('.cp-i')).display, ok: getComputedStyle(b.querySelector('.cp-ok')).display,
    title: b.title, hit: document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)?.closest('.copy') === b }; })()`);
const mouse = async (x, y) => c.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
// a fake clock for the page's timers (a check's own global, not the page's): once CLOCK is evaluated the page's setTimeout
// and clearTimeout hold their callbacks, `tick(ms)` runs those due in order, and `restore` hands what is left back to
// the real timers. So "still at 1.3 s, back at 1.5 s" reads the page's timer, not the machine's speed.
const CLOCK = `window.__clock = (() => { const st = window.setTimeout, ct = window.clearTimeout, q = new Map(); let now = 0, n = 1e9;
  window.setTimeout = (fn, ms = 0, ...a) => { q.set(++n, { at: now + Math.max(0, +ms || 0), fn, a }); return n; };
  window.clearTimeout = (i) => { if (!q.delete(i)) ct.call(window, i); };
  return { tick(ms) { const end = now + ms; for (;;) { let id = null, t = null; for (const [i, x] of q) if (x.at <= end && (!t || x.at < t.at)) { id = i; t = x; }
      if (!t) break; q.delete(id); now = t.at; t.fn(...t.a); } now = end; return true; },
    restore() { window.setTimeout = st; window.clearTimeout = ct; for (const [, x] of q) st.call(window, x.fn, Math.max(0, x.at - now), ...x.a); q.clear(); delete window.__clock; return true; } }; })(), true`;

for (const theme of ['light', 'dark']) {
  await c.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
  check(`${theme}: the page is in the ${theme} theme`, await until(`document.documentElement.dataset.theme === '${theme}'`));
  await mouse(5, 5);
  const off = await state();
  check(`${theme}: no button shows before the block is hovered`, off.op === 0, off);
  const r = await ev(`(() => { const r = ${PRE}.getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; })()`);
  await mouse(r.x, r.y);
  const on = await state();
  check(`${theme}: hovering the block shows the button at its top right corner`, on.op === 1 && on.hit && Math.abs(on.top - 3) < 1.5 && Math.abs(on.right - 3) < 1.5 && on.w === 20 && on.h === 20, on);
  check(`${theme}: the button has a 1px line and moves no text`, on.border === '1px' && on.text.join() === off.text.join(), [on.border, on.text, off.text]);
  // its depth is hard (2026-12-02): the bevel's 1px lines inside, never a blur
  check(`${theme}: the button has the bevel and no blurred shadow`, await ev(`(s => /inset/.test(s) && !/\\) -?[\\d.]+px -?[\\d.]+px [1-9]/.test(s))(getComputedStyle(${B}).boxShadow)`));
  await shot(c, path.join(stateDir, `copy-${theme}.png`), await ev(`(() => { const r = ${PRE}.getBoundingClientRect(); return { x: r.left - 30, y: r.top - 12, width: r.width + 42, height: r.height + 24 }; })()`));

  await ev(`window.__copied = []`);
  const b = await ev(`(() => { const r = ${B}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await mouse(b.x, b.y);
  await ev(CLOCK);
  await c.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x, y: b.y, button: 'left', clickCount: 1 });
  await c.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 });
  check(`${theme}: a click copies the block's exact text, the ! kept, no trailing newline`, await until(`window.__copied.length === 1`) && await ev(`window.__copied[0]`) === CMD, await ev(`window.__copied`));
  const done = await state();
  check(`${theme}: the check mark shows in place of the copy icon, in green`, done.done && done.ok === 'block' && done.icon === 'none' && done.op === 1 && done.title === 'Copied', done);
  check(`${theme}: the check mark is still`, await ev(`${B}.getAnimations({ subtree: true }).length === 0 && getComputedStyle(${B}.querySelector('.cp-ok')).animationName === 'none'`));
  await shot(c, path.join(stateDir, `copy-${theme}-done.png`), await ev(`(() => { const r = ${PRE}.getBoundingClientRect(); return { x: r.right - 120, y: r.top - 8, width: 128, height: 40 }; })()`));
  await ev(`__clock.tick(1300)`);
  check(`${theme}: it still shows the check at 1.3 s (the page's clock)`, (await state()).done);
  await ev(`__clock.tick(200)`);
  check(`${theme}: the copy icon is back at 1.5 s (the page's clock)`, await ev(`!${B}.classList.contains('done') && ${B}.title === 'Copy'`));
  await ev(`__clock.restore()`);
}

// Tab reaches the button; the second block's copy goes through the keyboard
await mouse(5, 5);
await ev(`(() => { window.__copied = []; ${PRE}.closest('.md').querySelectorAll('pre')[0].querySelector('.copy').focus(); return true; })()`);
await c.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
await c.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
const second = `document.querySelectorAll('[data-key="cp-1"] .md pre')[1].querySelector('.copy')`;
check('Tab moves to the next block\'s button, which shows while focused', await until(`document.activeElement === ${second}`) && await ev(`getComputedStyle(${second}).opacity === '1'`));
await c.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
await c.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
check('Enter on it copies that block\'s lines', await until(`window.__copied.length === 1`) && await ev(`window.__copied[0]`) === "git worktree list\ngit branch --list 'demo/*'", await ev(`window.__copied`));
c.print();
c.close();
