// The page's idle work and the sessions' memory (2026-11-30, the resource plan, options A and C).
// What keeps the web view busy while nothing changes:
// - Every running mark is animated as a box: the animation's target is an <svg> or an HTML element, never a shape
//   inside an <svg>, which WebKit restyles and repaints on the main thread each frame (docs/WKWebView and AppKit.md,
//   "Marks move as boxes"). Checked over every mark in marks.js's table, and on the page as loaded.
// - The 1 s ticker touches a ticking span only when its text changes: over 3 s with nothing sent, every mutation is in
//   a ticking span, and each span it touched reads differently at the end.
// - The main thread's work over 5 s idle stays under 50 ms a second (Performance.getMetrics TaskDuration): a loose
//   bound, so a per-frame cost shows and a slow machine doesn't fail it.
// Memory (resources.ts sends `session.mem` and `memory`; injected here, as the scripted SDK runs no process):
// - the session's memory in its header's quiet facts, none without it;
// - under pressure one still line above the session list, what the sessions use and the largest one by its title;
//   gone when the pressure ends.
// usage: run.sh resources (or node resources.mjs <url> <state-dir>); writes resources-low.png in the state folder
import { connect, sleep } from './cdp.mjs';
import { shot } from './helpers.mjs';
const [url, stateDir] = process.argv.slice(2);
const c = await connect();
const { ev, cdp, check } = c;

await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
await c.load(url + '#44444444', `__synopia.current()?.startsWith('44444444')`);
await sleep(500);

// what each running animation in a mark moves: a box (an <svg> or an HTML element) or a shape inside an <svg>
const TARGETS = `document.getAnimations().filter(a => a.playState === 'running' && a.effect?.target?.closest?.('.ind')).map(a => {
  const t = a.effect.target; return { inSvg: t instanceof SVGElement && !(t instanceof SVGSVGElement), el: t.tagName.toLowerCase() + '.' + (t.getAttribute('class') || '') }; })`;
const loaded = await ev(TARGETS);
check('the page as loaded has running marks', loaded.length > 0, String(loaded.length));
check('every running mark on the page is animated as a box, not a shape inside an <svg>', loaded.every((a) => !a.inSvg), JSON.stringify(loaded.filter((a) => a.inSvg).slice(0, 4)));
await ev(`document.body.insertAdjacentHTML('beforeend', '<div id="idle-marks" style="position:fixed;left:0;top:0;z-index:99;background:var(--canvas)">' + __synopia.marks().map(k => __synopia.mark(k, 12)).join('') + '</div>')`);
await sleep(200);
const table = await ev(TARGETS);
check('every mark in the table that moves is animated as a box', table.length > loaded.length && table.every((a) => !a.inSvg), JSON.stringify(table.filter((a) => a.inSvg).slice(0, 4)));
await ev(`document.getElementById('idle-marks').remove()`);

// the ticker: an idle session, nothing sent for 3 s
await ev(`document.querySelector('#groups .row[data-id^="11111111"]').click()`);
await c.until(`__synopia.current()?.startsWith('11111111')`);
await sleep(1200);
const TICK = '[data-live],[data-age],[data-until]';
await ev(`(() => { window.__idleTexts = new Map([...document.querySelectorAll('${TICK}')].map(e => [e, e.textContent])); window.__idleHit = new Set(); window.__idleOther = [];
  window.__idleObs = new MutationObserver(l => l.forEach(r => { const n = r.target.nodeType === 1 ? r.target : r.target.parentElement, s = n?.closest?.('${TICK}');
    if (s) __idleHit.add(s); else __idleOther.push((n?.tagName || '?') + '.' + (n?.className || '')); }));
  __idleObs.observe(document.documentElement, { childList: true, subtree: true, characterData: true }); })()`);
await sleep(3000);
const tick = await ev(`(() => { __idleObs.disconnect(); const same = [...__idleHit].filter(e => __idleTexts.get(e) === e.textContent).map(e => e.outerHTML.slice(0, 80));
  return { other: __idleOther.slice(0, 4), same, hit: __idleHit.size, spans: __idleTexts.size }; })()`);
check('idle for 3 s: nothing changes but the ticking spans', tick.other.length === 0, JSON.stringify(tick));
check('the ticker leaves a span alone when its text reads the same', tick.same.length === 0, JSON.stringify(tick));

// the main thread's idle work, on the working session (running marks on screen)
await ev(`document.querySelector('#groups .row[data-id^="44444444"]').click()`);
await c.until(`__synopia.current()?.startsWith('44444444')`);
await sleep(1000);
await cdp('Performance.enable');
const task = async () => (await cdp('Performance.getMetrics')).result.metrics.find((m) => m.name === 'TaskDuration').value;
const t0 = await task(), w0 = Date.now();
await sleep(5000);
const perS = ((await task()) - t0) / ((Date.now() - w0) / 1000) * 1000;
check('idle with running marks: the main thread works under 50 ms a second', perS < 50, perS.toFixed(1) + ' ms/s');

// memory in the header, and the warning line
const GiB = 1024 ** 3;
const meta = `document.querySelector('#conv .c-head .c-meta')?.textContent || ''`;
check('no memory in the header without a process', !/Memory/.test(await ev(meta)), await ev(meta));
await ev(`__synopia.inject({ t: 'session', id: __synopia.current(), mem: ${Math.round(2.9 * GiB)} })`);
check('the session\'s memory in its header, quiet like the folder', await c.until(`/Memory 2\\.9 GB\\.$/.test(${meta}.trim())`, 3000), await ev(meta));
check('in the header\'s grey', await ev(`getComputedStyle(document.querySelector('#conv .c-mem')).color === getComputedStyle(document.querySelector('#conv .c-meta')).color`));
await ev(`__synopia.inject({ t: 'session', id: __synopia.current(), mem: ${640 * 1024 * 1024} })`);
check('under 1 GB in MB', await c.until(`/Memory 640 MB\\.$/.test(${meta}.trim())`, 3000), await ev(meta));
const line = `(() => { const e = document.getElementById('mem-low'); return e && !e.hidden ? e.textContent : null; })()`;
check('no warning line while memory is fine', (await ev(line)) === null);
await ev(`(() => { const s = __synopia.data().find(s => s.id.startsWith('11111111')); __synopia.inject({ t: 'memory', low: true, total: ${Math.round(9.4 * GiB)}, sid: s.id, bytes: ${Math.round(3.2 * GiB)} }); })()`);
const title = await ev(`__synopia.data().find(s => s.id.startsWith('11111111')).title`);
check('under pressure: one line above the session list with the total and the largest session', await c.until(`${line} === ${JSON.stringify(`Memory is low: sessions use 9.4 GB. Largest: ${title}, 3.2 GB.`)}`, 3000), String(await ev(line)));
check('the line sits between the sidebar\'s head and the session list', await ev(`document.getElementById('mem-low').nextElementSibling?.id === 'groups' && document.getElementById('mem-low').previousElementSibling?.classList.contains('side-head')`));
check('it is still: nothing in it moves', await ev(`document.getElementById('mem-low').getAnimations({ subtree: true }).length === 0`));
await shot(c, stateDir + '/resources-low.png', { x: 0, y: 0, width: 1280, height: 200 });
await ev(`__synopia.inject({ t: 'memory', low: false, total: ${Math.round(4 * GiB)}, sid: null, bytes: null })`);
check('the line goes when the pressure ends', await c.until(`${line} === null`, 3000));
c.print(); c.close();
