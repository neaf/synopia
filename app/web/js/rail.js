/* Rail: the background work panel (requirements R7.1, R7.2): Main conversation, the running forks,
   subagents, shells and monitors as a tree, To review, and Past. Rebuilt whole on each render; its cards
   tween in and out (tween.js). Every row opens its item in the pane: a subagent or fork its transcript, a
   shell or monitor its output (bg-view.js). Claude's background shells and monitors have their card from their
   start; its foreground Bash, the turn's own step, has none (R7.1, 2026-11-26, the user's decision). Your runs and
   the refresh (runs.js): a card once it is due (3 s, or waiting for input), with who started it by its sign; one
   over sooner gets no card and no Past line. Your run waiting for input (`input`) is quiet: the still shell mark,
   "shell, waiting for input" (R8.2, 2026-12-01); the refresh waiting for input (`waits`) is red, the pause mark,
   "shell, waits for input". A detached process Claude left running (state.js detachedBg,
   2026-11-30) is a shell card from when it is found, "detached" for its kind word, "detached, ended" in Past. */
import { store, cur, view, mounted, nowish, agentsOf, agentById, agentName, bgById, bgAll, agentMs, isClaudeBg } from "./state.js";
import { bgState, cardDue, whoHTML } from "./runs.js";
import { esc, live, took, hhmm, cronWords } from "./format.js";
import { ind, kind, KG, kindKey, bgMarkKey, sessionMark } from "./marks.js";
import { lineTweens, graceScan, inGrace } from "./tween.js";

export const bgOf = bgAll; // Claude's shells and monitors and foreground Bash steps, your `!` runs, the refresh (state.js); the steps get no card
export { bgState };
const whoOf = b => b.own ? "you" : b.creds ? "synopia" : "claude";
/* a run with a card now or once (its Past line): Claude's background work always, yours and the refresh once due
   (runs.ts cardAt), never Claude's foreground Bash */
const timed = b => !isClaudeBg(b) && !b.step && b.cardAt !== null && b.cardAt !== undefined;
const carded = b => isClaudeBg(b) || timed(b);
const due = b => isClaudeBg(b) || cardDue(b);
const cronsOf = s => Array.isArray(s.crons) ? s.crons : [];
const hasBackground = s => agentsOf(s).length || cronsOf(s).length || bgOf(s).some(b => carded(b) && (bgState(b) !== "running" || due(b)));
/* a run's card came due since `from` (main.js's tick renders the panel then) */
export const cardsDue = (s, from, to) => bgOf(s).some(b => timed(b) && b.cardAt > from && b.cardAt <= to);
const bgMs = b => (b.end ? new Date(b.end) : (bgState(b) === "timed out" ? new Date(new Date(b.start).getTime() + b.timeout) : nowish)) - new Date(b.start);
/* every subagent, shell and monitor the panels show, with whether it runs, for the finish grace (tween.js) */
export function scanGrace() {
  graceScan([...store.sessions.values()].flatMap(s => [
    ...agentsOf(s).map(a => [s.id + "|" + a.id, !a.finished]),
    ...bgOf(s).map(b => [s.id + "|" + b.toolUseId, bgState(b) === "running"]),
  ]));
}
/* The panel's items for one session (R7.1): every subagent and fork, and each run with a card. `tree` is the Main
   conversation tree, each item with its `kids`: a subagent's own shells, monitors and subagents (2026-11-27) under it,
   the main thread's (or an orphan's) at the top, in the panel's order (forks, subagents, shells, monitors, then oldest
   first). One that just finished stays in it for its grace; a run shows once its card is due. A subagent waiting on its
   own background work runs: it stays with the still kind mark, its shells under it (docs/Claude Code transcripts.md,
   "A subagent waiting on its own background work"). `past`: the rest, newest first. The sidebar's sub-lines draw this
   same tree (R4.2, 2026-11-27), so the two can't drift apart. The session's scheduled tasks come last, one still line
   each with its schedule in words, for as long as its process has them (2026-11-30): they run nothing until they fire,
   and a fired one's turn is the main conversation's. */
const KIND_ORDER = { fork: 0, sub: 1, shell: 2, mon: 3 };
function itemsOf(s) {
  const all = [
    ...agentsOf(s).map(a => ({ key: a.id, agent: a, name: agentName(a), kind: a.fork ? "fork" : (a.type || "subagent"), start: a.start, end: a.finished ? a.end : null, running: !a.finished, waiting: !!a.waiting, failed: false, st: a.stopped ? "stopped" : "done", ms: agentMs(a) })),
    ...bgOf(s).filter(carded).map(b => { const st = bgState(b); return { key: b.toolUseId, bg: b, name: b.own || b.creds ? b.command : b.description || b.command, kind: b.kind, start: b.start,
      end: st === "running" ? null : (b.end || new Date(new Date(b.start).getTime() + (b.timeout || 0)).toISOString()), running: st === "running", failed: st === "failed", st, ms: bgMs(b),
      who: whoOf(b), waits: st === "running" && !!b.waiting && !b.own, input: st === "running" && !!b.waiting && !!b.own, due: due(b), detached: !!b.detached }; })
  ];
  for (const x of all) x.shown = x.bg ? (x.running ? x.due : inGrace(s.id, x.key)) : x.running || inGrace(s.id, x.key);
  const past = all.filter(x => !x.shown && !(x.bg && x.running)).sort((p, q) => new Date(q.end) - new Date(p.end));
  const running = all.filter(x => x.shown).sort((p, q) => (KIND_ORDER[kindKey(p)] - KIND_ORDER[kindKey(q)]) || (new Date(p.start) - new Date(q.start)));
  const up = x => x.bg ? x.bg.agentId : x.agent ? x.agent.parent : null;
  const parentOf = x => up(x) && running.some(y => y.agent && y.agent.id === up(x)) ? up(x) : null;
  for (const x of running) x.kids = x.agent ? running.filter(y => parentOf(y) === x.agent.id) : [];
  const crons = cronsOf(s).map(c => ({ key: "cron:" + c.id, cron: c, name: String(c.prompt || "").split("\n")[0], when: cronWords(c.schedule, c.recurring !== false), running: false, shown: true, kids: [] }));
  return { tree: [...running.filter(x => !parentOf(x)), ...crons], past };
}
/* the word after a card's name: its kind, "detached" for a process Claude left running past its Bash call (2026-11-30) */
const kindWord = x => x.detached ? "detached" : KG[kindKey(x)][0];
/* the Main conversation tree of a session (the sidebar's sub-lines, R4.2) */
export const mainTree = s => itemsOf(s).tree;
/* a scheduled task's line: the clock, its prompt's first line, "scheduled" and its schedule in words. No timer and
   nothing to open: it is a plan, not work (2026-11-30) */
const cronHTML = x => `<div class="kid" data-line="${esc(x.key)}"><i class="tg"></i><div class="card kc-cron sched" title="${esc(x.cron.schedule)}">${ind("s_cron")}<span class="n">${esc(x.name)}</span><span class="m"><span class="kw">${esc(KG.cron[0])}</span>, ${esc(x.when)}</span><span class="d"></span></div></div>`;
/* Past draws its newest PAST lines (2026-11-30): the panel is rebuilt on each change, and a long day's Past grew
   without end. The one on screen stays, however old; an older one opens from its step in the transcript, and the
   count says how many there are. */
const PAST = 50;
const pastShown = (list, A, B) => list.length <= PAST ? list
  : list.filter((x, i) => i < PAST || (A && x.agent && x.agent.id === A.id) || (B && x.bg && x.bg.toolUseId === B.toolUseId));
/* No Stop row (author, 2026-11-24): it moved the panel when switching subagents. A key comes when it's
   needed; until then a runaway background task ends with its session. */
/* A: the subagent shown, B: the shell or monitor shown (R7.2: each opens in the pane, no card expands) */
export function railHTML(s, A, B = null) { // exported for the escape test
  if (!hasBackground(s)) return "";
  scanGrace();
  const { tree: now, past } = itemsOf(s);
  const nameOfAgent = id => (a => a ? agentName(a) : "a subagent")(agentsOf(s).find(a => a.id === id));
  const attrs = x => x.agent ? `data-agent="${esc(x.agent.id)}" aria-current="${!!(A && A.id === x.agent.id)}"` : `data-bg="${esc(x.key)}" aria-current="${!!(B && B.toolUseId === x.key)}"`;
  return `<aside class="rail panel" aria-label="Background work" data-sid="${esc(s.id)}">
    <div class="now">
      <button class="main-row" data-back-main data-state="${s.state.light}" aria-current="${!A && !B}">${sessionMark(s)}<b>Main conversation</b><span class="m">${(n => n ? `${n} running in the background` : "Nothing running in the background")(now.filter(x => x.running && (!x.bg || isClaudeBg(x.bg))).length)}</span><span class="w">${esc(s.state.light === "red" ? "Needs you" : s.state.word + (s.state.detail?.queued ? `, ${s.state.detail.queued} queued` : ""))}</span></button>
      ${(function kids(xs) { return xs.length ? `<div class="kids">${xs.map(x => { if (x.cron) return cronHTML(x); const ks = x.kids; return `<div class="kid${ks.length ? " parent" : ""}" data-line="${esc(x.key)}"><i class="tg"></i><button class="card kc-${kindKey(x)}${x.running ? "" : " ended"}${x.waiting ? " waiting" : ""}${x.waits ? " waits" : ""}${x.input ? " input" : ""}" ${attrs(x)}>${x.waits ? ind("pause") : x.waiting || x.input ? ind("s_" + kindKey(x)) : x.running ? ind(bgMarkKey(x)) : `<span class="pm">${ind(bgMarkKey(x))}${ind("s_" + kindKey(x))}</span>`}<span class="n">${whoHTML(x.who)}${esc(x.name)}</span><span class="m"><span class="kw">${esc(kindWord(x))}</span>, ${x.waits ? "waits for input" : x.input ? "waiting for input" : `started ${x.who === "you" ? "by you " : x.who === "synopia" ? "by Synopia " : ""}${hhmm(x.start)}`}${x.waiting ? ", waiting on its background work" : ""}${x.agent && x.agent.noReport ? ", ended without a report" : ""}</span><span class="d">${x.running ? live(x.start, x.ms) : took(x.ms)}</span></button>${kids(ks)}</div>`; }).join("")}</div>` : ""; })(now)}
    </div>
    ${(rv => rv.length ? `<div class="review"><h3>To review <span class="cnt">${rv.length}</span></h3>
      ${rv.map(x => `<div class="rv"><button class="rv-open" ${attrs(x)}>${ind("review")}<span class="n">${esc(x.name.replace(/^for review:\s*/i, ""))}</span><span class="m">${kind(kindKey(x))} finished ${hhmm(x.end)}</span></button>
        <button class="btn quiet rv-done" data-reviewed="${esc(x.agent.id)}">Mark reviewed</button></div>`).join("")}</div>` : "")(past.filter(x => bgMarkKey(x) === "review"))}
    <div class="past" id="past">
      ${past.length ? `<h3>Past <span class="cnt">${past.length}</span></h3>` : ""}
      ${pastShown(past.filter(x => bgMarkKey(x) !== "review"), A, B).map(x => `<button class="pr ${x.failed ? "failed" : ""}" ${attrs(x)}><span class="pm">${ind(bgMarkKey(x))}${ind("s_" + kindKey(x))}</span><span class="n">${whoHTML(x.who)}${esc(x.name)}${x.st === "timed out" ? ` <span class="k">timed out</span>` : x.detached ? ` <span class="k">detached, ${x.st === "killed" ? "stopped" : "ended"}</span>` : x.failed ? ` <span class="k">failed</span>` : x.bg && x.bg.leftover ? ` <span class="k">left over</span>` : x.agent && x.agent.noReport ? ` <span class="k">ended without a report</span>` : ""}${x.bg && x.bg.agentId ? ` <span class="in">in ${esc(nameOfAgent(x.bg.agentId))}</span>` : ""}</span><span class="d">${took(x.ms)}</span></button>`).join("")}
    </div>
  </aside>`;
}
/* running items coming into and leaving the tree tween like the sidebar's sub-lines (tween.js); each child holds
   its own guide, so the guides follow its height on every frame */
const railTw = lineTweens({
  sel: ".kid", groups: el => new Map([[el.dataset.sid, el]]), id: "rail-line", cls: { tw: "tw", gone: "gone" },
  box: (n, h) => ({ open: { height: h, paddingTop: "5.5px" }, shut: { height: "0px", paddingTop: "0px" } }),
  fade: n => [...n.children].filter(c => !c.classList.contains("tg")),
  place: (g, n, after, parent, find) => {
    if (after) { after.after(n); return; }
    const host = parent ? find(parent) : g.querySelector(".now"); if (!host) return;
    let ks = host.querySelector(":scope > .kids");
    if (!ks) { ks = document.createElement("div"); ks.className = "kids"; host.append(ks); }
    ks.prepend(n);
  },
});

export function renderRail() {
  const s = cur(), conv = document.getElementById("conv"); if (!s || !mounted) return;
  const A = view && agentById(s, view), B = view && !A ? bgById(s, view) : null;
  const old = conv.querySelector(".rail"), html = railHTML(s, A, B), before = old ? railTw.snap(old) : new Map();
  /* the panel coming or going changes the log's width: a log at its end stays there (a run's card comes 3 s in) */
  const log = document.getElementById("log"), was = conv.classList.contains("no-rail"), atEnd = !!log && log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  if (old && html) old.outerHTML = html; else if (old) old.remove(); else if (html) conv.insertAdjacentHTML("beforeend", html);
  conv.classList.toggle("no-rail", !hasBackground(s));
  if (log && atEnd && was !== conv.classList.contains("no-rail")) log.scrollTop = log.scrollHeight;
  const rail = conv.querySelector(".rail"); if (rail) railTw.run(rail, before); // its children tween in and out
}
