// CDP helpers for the page checks: connect to the headless Chrome run.sh started, load the page and wait
// until it is ready, evaluate, real keys and mouse.
import { WebSocket } from '../../../backend/node_modules/ws/wrapper.mjs';
import { sleep, PageError, until as poll } from './helpers.mjs';
export { sleep };

// counts the page's socket messages by type, before the page's own handler sees them (a listener added
// in the constructor runs before the onmessage the page sets later); not subject to the page's CSP
const SEEN = `window.__synSeen = {}; (() => { const W = window.WebSocket;
  window.WebSocket = class extends W { constructor(...a) { super(...a); this.addEventListener('message', (e) => { try { const t = JSON.parse(e.data).t; __synSeen[t] = (__synSeen[t] || 0) + 1; } catch {} }); } }; })();`;
// ready: the first hello applied, the sidebar rendered, the current view on screen with its first items (or a
// shell's or monitor's first output), no
// ui restore in flight (the page's half is __synopia.ready(), js/test-api.js), and the window visible and focused
const READY = `typeof __synSeen === 'object' && __synSeen.hello >= 1 && typeof __synopia === 'object' && __synopia.ready()
  && (!__synopia.current() || __synSeen.items >= 1 || __synSeen.output >= 1) && document.visibilityState === 'visible' && document.hasFocus()`;

export async function connect(port = +process.env.SYNOPIA_CHROME_PORT, limit = 180_000) {
  if (!port) throw new Error('no SYNOPIA_CHROME_PORT: run the check with app/web/dev/cdp/run.sh <name>');
  // a whole check never hangs: run.sh's table shows the timeout (`limit`, 180 s unless a long run asks for more)
  setTimeout(() => { console.log(`FAIL the check timed out after ${limit / 1000} s`); process.exit(2); }, limit).unref();
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  let n = 0; const waiting = new Map();
  const listeners = [];
  ws.on('message', (d) => { const m = JSON.parse(d); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } else if (m.method) listeners.forEach((f) => f(m)); });
  ws.on('close', () => { for (const [id, r] of waiting) { waiting.delete(id); r({ error: { message: 'CDP closed' } }); } });
  let cdp = (method, params = {}) => new Promise((r) => {
    const id = ++n; const t = setTimeout(() => { if (waiting.delete(id)) r({ error: { message: method + ' timed out' } }); }, 30_000);
    waiting.set(id, (m) => { clearTimeout(t); r(m); }); ws.send(JSON.stringify({ id, method, params }));
  });
  // ev throws on a page exception or a failed evaluate, so a renamed global fails its check
  const ev = async (expr) => {
    const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    const err = !r.result ? r.error?.message : r.result.exceptionDetails && (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    if (err) throw new PageError(String(err).split('\n')[0], expr);
    return r.result.result.value;
  };
  // helpers.mjs `until`: === true, a page exception on the last try is rethrown
  function until(expr, ms) { return poll(ev, expr, ms); }
  // a page that reports hidden or unfocused gets no animation frames, and each mouse event waits ~5 s
  await cdp('Page.enable');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp('Page.bringToFront');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: SEEN });
  // SYNOPIA_CDP_THEME=dark (or light): the system appearance the page sees, so any check runs in either theme;
  // kept when a check sets its own media features (reduced motion)
  const theme = process.env.SYNOPIA_CDP_THEME;
  if (theme) {
    const set = cdp;
    cdp = (method, params = {}) => method !== 'Emulation.setEmulatedMedia' || (params.features || []).some((f) => f.name === 'prefers-color-scheme') ? set(method, params)
      : set(method, { ...params, features: [...(params.features || []), { name: 'prefers-color-scheme', value: theme }] });
    await cdp('Emulation.setEmulatedMedia', { features: [] });
  }
  const results = [];
  // passes only on true: a truthy string or number is a failure, so every check states what it expects
  const check = (name, ok, extra = '') => {
    const pass = ok === true;
    const got = pass || typeof ok === 'boolean' ? '' : ` (got ${typeof ok} ${JSON.stringify(ok)?.slice(0, 80)})`;
    results.push((pass ? 'pass' : 'FAIL') + ' ' + name + got + (extra && !pass ? ' ' + extra : ''));
  };
  // a throw anywhere in the check (ev on a page exception, among others) fails it with what was counted so far
  const crash = (e) => { results.push('FAIL the check threw: ' + (e?.message || String(e))); print(); process.exit(1); };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
  // headless Chrome can drop the first key after a load: before the first key on each document, send a
  // no-op Shift until the page sees one
  const raw = async (k, opts = {}) => {
    const mod = (opts.alt ? 1 : 0) | (opts.ctrl ? 2 : 0) | (opts.meta ? 4 : 0) | (opts.shift ? 8 : 0);
    const text = k.length === 1 && !opts.meta ? k : undefined;
    const base = { key: k, code: opts.code, modifiers: mod, windowsVirtualKeyCode: opts.vk, nativeVirtualKeyCode: opts.vk };
    await cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  };
  const prime = async () => {
    if ((await ev(`window.__synKeys === true`)) === true) return true;
    await ev(`window.__synKeys || (window.__synKeys = 'armed', window.addEventListener('keydown', () => { window.__synKeys = true; }, { capture: true, once: true }), 1)`);
    for (let i = 0; i < 20; i++) {
      await cdp('Page.bringToFront');
      await raw('Shift', { code: 'ShiftLeft', vk: 16 });
      if (await until(`window.__synKeys === true`, 250)) return true;
    }
    return false;
  };
  // a real key press through CDP
  const key = async (k, opts = {}) => { if (!(await prime())) check('the page takes keys', false, 'no keydown after 20 no-op keys'); await raw(k, opts); };
  // navigate and wait for the ready signal (above); `extra` is an expression the check also needs true
  const load = async (url, extra = 'true', ms = 15_000) => {
    await cdp('Page.bringToFront');
    await cdp('Page.navigate', { url });
    let ok, threw = '';
    try { ok = await until(`(${READY}) && (${extra})`, ms); } catch (e) { ok = false; threw = e.message + ' '; }
    if (!ok) check('the page is ready after load', false, threw + JSON.stringify(await ev(`({ seen: typeof __synSeen === 'object' ? __synSeen : null,
      page: typeof __synopia === 'object' ? __synopia.readiness() : 'no __synopia', visible: document.visibilityState, focus: document.hasFocus() })`)));
    else await prime();
    return ok;
  };
  const mouse = (type, x, y) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  // a check that recorded nothing fails: "0/0 pass" is never a pass
  const print = () => {
    if (!results.length) results.push('FAIL no checks ran');
    const f = results.filter((r) => r.startsWith('FAIL'));
    console.log(`${results.length - f.length}/${results.length} pass`); f.forEach((x) => console.log(x));
    if (f.length) process.exitCode = 1;
  };
  // the page's main-thread work, for the perf mode (run.sh perf): CPU throttling off, a Chrome trace from now until
  // the returned stop() resolves, and the renderer main thread's tasks in it (`RunTask`): {total, longest, tasks},
  // in ms. A task's duration is CPU work plus the time the thread was kept off the CPU, so it is measured with one
  // suite running, never under run.sh all
  const trace = async () => {
    await cdp('Emulation.setCPUThrottlingRate', { rate: 1 });
    const events = [];
    let complete; const finished = new Promise((r) => { complete = r; });
    const l = (m) => { if (m.method === 'Tracing.dataCollected') events.push(...m.params.value); else if (m.method === 'Tracing.tracingComplete') complete(); };
    listeners.push(l);
    const r = await cdp('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['__metadata', 'devtools.timeline', 'disabled-by-default-devtools.timeline'] } });
    if (r.error) throw new Error('Tracing.start: ' + r.error.message);
    return async () => {
      await cdp('Tracing.end'); await finished; listeners.splice(listeners.indexOf(l), 1);
      const main = new Set(events.filter((e) => e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain').map((e) => `${e.pid}:${e.tid}`));
      const by = new Map(); // per renderer main thread: the page's is the busiest one
      for (const e of events) if (e.ph === 'X' && e.name === 'RunTask' && main.has(`${e.pid}:${e.tid}`)) { const k = `${e.pid}:${e.tid}`; (by.get(k) || by.set(k, []).get(k)).push([e.ts, e.ts + e.dur]); }
      // a task run inside another (a nested loop) counts once: the outermost tasks only
      const outer = (ts) => { const o = []; for (const t of ts.sort((a, b) => a[0] - b[0] || b[1] - a[1])) if (!o.length || t[0] >= o[o.length - 1][1]) o.push(t); return o; };
      const ms = ([a, b]) => (b - a) / 1000, sum = (ts) => ts.reduce((s, t) => s + ms(t), 0);
      const [k, ts] = [...by].map(([k, ts]) => [k, outer(ts)]).sort((a, b) => sum(b[1]) - sum(a[1]))[0] || ['', []];
      const top = ts.reduce((a, t) => (!a || ms(t) > ms(a) ? t : a), null);
      // what the longest task spent its time in: its three longest events, for a failure's message
      const inTop = !top ? [] : events.filter((e) => e.ph === 'X' && e.name !== 'RunTask' && `${e.pid}:${e.tid}` === k && e.ts >= top[0] && e.ts + e.dur <= top[1])
        .sort((a, b) => b.dur - a.dur).slice(0, 3).map((e) => `${e.name} ${Math.round(e.dur / 1000)}`);
      const all = events.filter((e) => e.ph === 'X' && e.ts > 0).map((e) => e.ts); // the trace's length, for a reading
      const span = all.length ? Math.round((all.reduce((a, b) => Math.max(a, b)) - all.reduce((a, b) => Math.min(a, b))) / 1000) : 0;
      return { total: Math.round(sum(ts)), longest: top ? Math.round(ms(top)) : 0, tasks: ts.length, span, inLongest: inTop };
    };
  };
  return { cdp, ev, until, check, results, key, load, mouse, print, trace, onEvent: (f) => listeners.push(f), close: () => ws.close() };
}
