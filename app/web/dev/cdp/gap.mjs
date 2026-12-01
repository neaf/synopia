// The gap between groups (R4.5, 2026-12-01), in light and dark, with real pointer events (CDP Input). While a session
// is dragged the gaps open (between two groups, and after the last one above Not in a group), with the sub-lines'
// tween, each a dashed 1px outline reading "New group"; a row's edge still shows the insert line. A drop there makes a
// group of that session alone, at that place, its name field open on the session's title, which Esc keeps. One
// dragged out of a two-session group leaves both with one session. A session alone in its group opens no gap.
// usage: run.sh gap (or node gap.mjs <url> <state-dir>). Writes gap-<theme>.png.
import path from 'node:path';
import { connect, sleep } from './cdp.mjs';
import { shot } from './helpers.mjs';

const [url, stateDir] = process.argv.slice(2);
const c = await connect();
const { ev, check, until, mouse } = c;
await c.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await c.load(url);

const ROW = (p) => `[...document.querySelectorAll('#groups .row')].find(r => r.dataset.id.startsWith('${p}'))`;
// the gap right after the group that holds session p (the next one is a group or Not in a group)
const GAP_AFTER = (p) => `${ROW(p)}.closest('section').nextElementSibling`;
const rect = (sel) => ev(`(() => { const e = ${sel}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top, h: r.height }; })()`);
const title = (p) => ev(`__synopia.data().find(s => s.id.startsWith('${p}')).title`);
// the layout as the backend sent it, the open sessions by first digit, with the group names
const L = () => ev(`(() => { const l = __synopia.layout(), open = new Set(__synopia.data().map(s => s.id)), shown = ids => ids.filter(id => open.has(id)).map(x => x[0]);
  return JSON.stringify({ groups: l.groups.map(g => ({ name: g.name, ids: shown(g.ids) })).filter(g => g.ids.length), others: shown(l.others) }); })()`);
const settle = async () => { await sleep(50); if (!(await until('__synopia.acting() === 0', 3000))) check('intent acked', false); };
const gaps = () => ev(`[...document.querySelectorAll('#groups .g-gap')].map(g => { const s = getComputedStyle(g); return { shown: s.display !== 'none', h: g.getBoundingClientRect().height,
  border: s.borderTopStyle + ' ' + s.borderTopWidth, text: g.textContent.trim() }; })`);
const target = () => ev(`(t => t ? [...t.classList].find(x => x.startsWith('drop-')) : null)(document.querySelector('.drop-before,.drop-after,.drop-merge,.drop-into,.drop-gap'))`);

// presses on session p and moves past the 5px start; the gaps open
async function start(p) {
  const a = await rect(ROW(p));
  await mouse('mousePressed', a.x, a.y + a.h / 2);
  await mouse('mouseMoved', a.x + 6, a.y + a.h / 2 + 6);
  return a;
}
// moves over `sel` at fraction f of its height, once the gaps stand open
async function over(sel, f = 0.5) {
  await sleep(400);
  const b = await rect(sel);
  if (!b) return null;
  await mouse('mouseMoved', b.x, b.y + b.h * f - 4);
  await mouse('mouseMoved', b.x, b.y + b.h * f);
  return b;
}
async function release(b) { await mouse('mouseReleased', b.x, b.y + b.h / 2); await settle(); }
const nameField = () => ev(`(i => i && document.activeElement === i ? { value: i.value, selected: i.selectionStart === 0 && i.selectionEnd === i.value.length } : null)(document.getElementById('g-input'))`);
const esc = async () => { await ev(`document.getElementById('g-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await settle(); };

check('start: all in Not in a group', (await L()) === '{"groups":[],"others":["1","2","3","4","5"]}', await L());
check('no gap shows before a drag', (await gaps()).every(g => !g.shown), await gaps());

// light: 1 and 2; dark: 4 and 5, then 3 into the gap between two groups
for (const [theme, one, two] of [['light', '1', '2'], ['dark', '4', '5']]) {
  await c.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
  check(`${theme}: the page is in the ${theme} theme`, await until(`document.documentElement.dataset.theme === '${theme}'`));
  const before = JSON.parse(await L()), T1 = await title(one), T2 = await title(two);

  // a session not in a group, into the gap after the last group
  await start(one);
  check(`${theme}: the gaps open with the tween`, await ev(`document.getAnimations().some(a => a.id === 'side-gap')`));
  const last = `[...document.querySelectorAll('#groups .g-gap')].at(-1)`;
  let b = await over(last);
  const g = await gaps();
  check(`${theme}: one gap per group boundary, a dashed 1px outline reading New group`, g.length === Math.max(before.groups.length, 1) && g.every(x => x.shown && x.border === 'dashed 1px' && x.text === 'New group'), g);
  check(`${theme}: an open gap is about a row's height`, g.every(x => Math.abs(x.h - 32) < 1), g.map(x => x.h));
  check(`${theme}: the gap under the pointer is the target`, (await target()) === 'drop-gap', await target());
  await shot(c, path.join(stateDir, `gap-${theme}.png`), await ev(`(r => ({ x: r.left, y: r.top, width: r.width, height: Math.min(r.height, 700) }))(document.querySelector('.side').getBoundingClientRect())`));
  await over(ROW(two), 0.12);
  check(`${theme}: a row's edge still shows the insert line`, (await target()) === 'drop-before', await target());
  b = await over(last);
  await release(b);
  const made = { name: T1, ids: [one] };
  check(`${theme}: the drop makes a group of the session alone, after the last group`, (await L()) === JSON.stringify({ groups: [...before.groups, made], others: before.others.filter(x => x !== one) }), await L());
  const f = await nameField();
  check(`${theme}: the name field opens on the session's title, selected`, f?.value === T1 && f.selected, f);
  await esc();
  check(`${theme}: Esc keeps the session's title as the name`, JSON.parse(await L()).groups.at(-1).name === T1 && !(await ev(`!!document.getElementById('g-input')`)), await L());
  await sleep(400);
  check(`${theme}: the gaps are gone after the drop`, (await gaps()).every(x => !x.shown), await gaps());

  // a session alone in its group opens no gap
  await start(one);
  b = await over(`document.querySelector('.others .th')`, 0.5);
  check(`${theme}: dragging a session alone in its group opens no gap`, (await gaps()).every(x => !x.shown), await gaps());
  await c.key('Escape', { vk: 27 });
  await mouse('mouseReleased', b?.x ?? 0, b?.y ?? 0);
  await settle();

  // a second session into that group (the middle of a grouped row inserts), then out of it into the gap after it
  await start(two); b = await over(ROW(one), 0.5); await release(b);
  check(`${theme}: a two-session group`, JSON.parse(await L()).groups.at(-1).ids.join() === [one, two].join(), await L());
  await start(two); b = await over(GAP_AFTER(one)); await release(b);
  check(`${theme}: the name field opens on the moved session's title`, (await nameField())?.value === T2, await nameField());
  await esc();
  const gs = JSON.parse(await L()).groups;
  check(`${theme}: moved out of a two-session group, both groups hold one session`, JSON.stringify(gs.slice(-2)) === JSON.stringify([{ name: T1, ids: [one] }, { name: T2, ids: [two] }]), await L());
}

// the gap between two groups: the new group lands there
const T3 = await title('3');
const before = JSON.parse(await L());
await start('3');
const b = await over(GAP_AFTER('1'));
check('the gap between two groups is a target', (await target()) === 'drop-gap', await target());
await release(b);
await esc();
const at = before.groups.findIndex(g => g.ids.includes('1')) + 1;
check('a drop between two groups puts the new group there', (await L()) === JSON.stringify({ groups: [...before.groups.slice(0, at), { name: T3, ids: ['3'] }, ...before.groups.slice(at)], others: [] }), await L());
c.print(); c.close();
