/* Format: escaping, clocks, durations and the model label. DOM-free (app/web/test/format.test.js runs it
   in Node). Every string that goes into HTML, as text or as an attribute, passes through esc. */
export const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/* A step's line (R5.6, 2026-11-26): one line at any width. `head` and `tail` (HTML) stay whole; `mid` (HTML, the step's
   target) gives way with an ellipsis, so `Bash(cd ~/… long command…)` keeps its name and its closing bracket. A line
   break in it reads as a space (app.css .oneln). */
export const lineHTML = (head, mid = "", tail = "") =>
  `<span class="oneln">${head ? `<span>${head}</span>` : ""}${mid ? `<span class="oneln-t">${mid}</span>` : ""}${tail ? `<span>${tail}</span>` : ""}</span>`;

/* ---------- durations ---------- */
/* a step's or a turn's length, as the CLI writes it: "5s", "8m", "1h 12m" */
export function took(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
/* a running time, to the second while under an hour: "42s", "3m 05s", "1h 12m" */
export function tookLive(ms) {
  const t = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
}
/* how long since a time (ms): "5 min", "2 h 10 min", "3 d" */
export function dur(ms) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d`;
}
/* how long ago, in one unit, for the Open list and the folder list: "4 min ago", "2 h ago", "3 d ago", and
   months past 60 days ("9 mo ago") */
export function ago(ms) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000)), d = Math.floor(m / 1440);
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : d <= 60 ? `${d} d ago` : `${Math.floor(d / 30)} mo ago`;
}
/* memory (resources.ts, 2026-11-30): "640 MB" under 1 GB (binary units, as Activity Monitor shows them), else "2.9 GB" */
export function bytes(n) {
  const MB = 1024 * 1024, GB = 1024 * MB;
  return n < GB ? `${Math.round(n / (10 * MB)) * 10} MB` : `${(n / GB).toFixed(1)} GB`;
}
/* a countdown to a time (ms), the rate-limit retry: "in 38s", then "now" */
export const left = at => { const s = Math.round((at - Date.now()) / 1000); return s > 0 ? `in ${s}s` : "now"; };

/* The same three as spans the 1 s ticker keeps current (main.js), and a block's signature leaves out
   (`still`): data-live holds the start (ISO), data-age the time (ms), data-until the end (ms). */
export const live = (startIso, ms) => `<span data-live="${esc(startIso)}">${tookLive(ms)}</span>`;
export const age = ms => `<span data-age="${esc(ms)}">${dur(ms)}</span>`;
export const until = at => `<span data-until="${esc(at)}">${esc(left(at))}</span>`;
/* A block's signature (transcript.js, card.js): the ticking spans' text doesn't count as a change, so a
   block or card isn't replaced each second. */
export const still = html => html.replace(/(<span data-(?:live|age|until)="[^"]*">)[^<]*/g, "$1");

/* ---------- clocks ---------- */
/* times follow macOS's 12- or 24-hour setting, which the app passes in as window.SYNOPIA_CLOCK24 (the web
   view's locale can't see it; docs/WKWebView and AppKit.md); without it the locale decides */
const hourOpts = () => typeof globalThis.SYNOPIA_CLOCK24 === "boolean" ? { hourCycle: globalThis.SYNOPIA_CLOCK24 ? "h23" : "h12" } : {};
export const hhmm = ts => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", ...hourOpts() });
export const day = ts => new Date(ts).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
/* when a transcript row appeared, for the tip over its mark (2026-11-26): "16:34:12" today, "25 Nov, 16:34:12" on another
   day, with the year when it isn't this one; "" for no time */
export function markTime(ts, now = Date.now()) {
  const d = new Date(ts), n = new Date(now); if (ts === null || ts === undefined || ts === "" || isNaN(d)) return "";
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", ...hourOpts() });
  if (d.toDateString() === n.toDateString()) return time;
  return `${d.getDate()} ${d.toLocaleDateString([], { month: "short" })}${d.getFullYear() !== n.getFullYear() ? ` ${d.getFullYear()}` : ""}, ${time}`;
}
/* ---------- schedules ---------- */
/* A scheduled task's cron expression in words, for its line in the panel (R7.1, 2026-11-30): "0 9,14 * * 1-5" reads
   "weekdays at 9:00 and 14:00", "*\/10 * * * *" "every 10 minutes", a one-shot's "5 15 30 11 *" "once on 30 Nov at
   15:05". The CLI's own five fields, local time (docs/Agent SDK.md, "Scheduled tasks"); a shape it doesn't word stays
   the expression. Times follow the clock setting, as hhmm. */
const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
const and = xs => xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
/* a field's values, or null for a shape other than numbers, ranges and lists */
function values(f, lo, hi) {
  const out = [];
  for (const part of f.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part); if (!m) return null;
    const a = +m[1], b = m[2] === undefined ? a : +m[2];
    if (a < lo || b > hi || a > b) return null;
    for (let v = a; v <= b; v++) out.push(v);
  }
  return [...new Set(out)];
}
const clock = (h, m) => new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", ...hourOpts() }).replace(/^0(?=\d)/, ""); // "9:00", not "09:00"
export function cronWords(expr, recurring = true) {
  const raw = String(expr ?? "").trim(), f = raw.split(/\s+/);
  if (f.length !== 5) return raw;
  const [mi, ho, dom, mon, dow] = f, anyDay = dom === "*" && mon === "*" && dow === "*";
  if (anyDay && ho === "*") {
    if (mi === "*") return "every minute";
    const st = /^\*\/(\d+)$/.exec(mi); if (st) return +st[1] === 1 ? "every minute" : `every ${+st[1]} minutes`;
    const ms = values(mi, 0, 59); if (ms && ms.length === 1) return `every hour at :${String(ms[0]).padStart(2, "0")}`;
    return raw;
  }
  const ms = values(mi, 0, 59), hs = values(ho, 0, 23);
  if (anyDay && ms && ms.length === 1) { const st = /^\*\/(\d+)$/.exec(ho); if (st) return `every ${+st[1]} hours at :${String(ms[0]).padStart(2, "0")}`; }
  if (!ms || !hs || ms.length * hs.length > 4) return raw;
  const at = "at " + and(hs.flatMap(h => ms.map(m => clock(h, m))));
  let days = null;
  if (!recurring && dom === "*" && mon === "*" && dow === "*") return `once ${at}`;
  if (dom === "*" && mon === "*") {
    const ds = dow === "*" ? null : values(dow, 0, 7)?.map(d => d % 7);
    const set = ds && [...new Set(ds)].sort((a, b) => a - b).join(",");
    days = dow === "*" ? "every day" : !set ? null : set === "1,2,3,4,5" ? "weekdays" : set === "0,6" ? "weekends" : set === "0,1,2,3,4,5,6" ? "every day" : and([...new Set(ds)].map(d => DAYS[d]));
  } else if (dow === "*") {
    const dd = values(dom, 1, 31), mm = mon === "*" ? null : values(mon, 1, 12);
    if (dd && dd.length === 1 && mon === "*") days = `on day ${dd[0]} of each month`;
    else if (dd && dd.length === 1 && mm && mm.length === 1) {
      const date = `${dd[0]} ${new Date(2000, mm[0] - 1, 1).toLocaleDateString([], { month: "short" })}`; // as markTime's
      days = recurring ? `every year on ${date}` : `once on ${date}`;
    }
  }
  return days ? `${days} ${at}` : raw;
}

/* the attribute a row's mark carries its time in (mark-time.js shows it); a time in ms becomes ISO */
export const markAt = ts => ts === null || ts === undefined || ts === "" ? "" : ` data-at="${esc(typeof ts === "number" ? new Date(ts).toISOString() : ts)}"`;

/* ---------- the model ---------- */
/* A model id as a name, until the folder's menu names it: "eu.anthropic.claude-opus-5-5[1m]" reads
   "Claude Opus 5.5 (1M context)". Region and provider prefixes, an ARN's path, a date, a Vertex `@`
   version and a Bedrock `-v1:0` go (docs/Agent SDK.md); a bare alias ("haiku") reads "Claude Haiku";
   anything else stays. */
export function modelLabel(id) {
  let s = String(id ?? "").trim(); if (!s) return "Default";
  const big = /\[1m\]$/i.test(s); s = s.replace(/\[1m\]$/i, "");
  s = s.slice(s.lastIndexOf("/") + 1).replace(/^([a-z]{2,7}\.)*anthropic\./i, "").replace(/^[a-z]{2,7}\.(?=claude-)/i, "")
    .replace(/@.*$/, "").replace(/-v\d+(:\d+)?$/i, "").replace(/-\d{8}$/, "").replace(/-latest$/i, "");
  const fam = /^(opus|sonnet|haiku)$/i.test(s) ? [s] : null;
  const m = fam ? null : /^claude-((?:[a-z]+|\d+)(?:-(?:[a-z]+|\d+))*)$/i.exec(s);
  if (!fam && !m) return String(id);
  const parts = fam || m[1].split("-"), word = parts.filter(p => !/^\d+$/.test(p)), num = parts.filter(p => /^\d+$/.test(p));
  const name = ["Claude", ...word.map(w => w[0].toUpperCase() + w.slice(1).toLowerCase()), ...(num.length ? [num.join(".")] : [])].join(" ");
  return big ? `${name} (1M context)` : name;
}
