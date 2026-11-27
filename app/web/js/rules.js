/* Rules: the rules line and the rules card (R3.17, R5.17, FR-HAR-06, FR-HAR-07; the accepted design is option B of
   prototype/storyboards/conflict-card-storyboard.html). The backend's `harness` frame of the session's folder
   (assess.ts, state.js harnessOf) is the one source; this module only draws it and sends your choice.
   - The line: one quiet grey line above the box while a conflict is undecided, "Rules differ: N points in your
     CLAUDE.md". No mark, no red: it never makes the session Needs you, and it has no Later.
   - The card, opened in place by a click on the line or by /rules: the undecided conflicts one at a time ("1 of 2"),
     both rules quoted, why they clash, and Use Synopia's, Keep mine or a merged wording. Nothing is preselected:
     Choose stays off until you pick. With nothing undecided, /rules lists every finding to change a decision.
   card.js puts the line or the card in the dock when no question card or status line is up; keys.js hands it
   the keys while the card is open. */
import { cur, view, harnessOf } from "./state.js";
import { act } from "./connection.js";
import { esc } from "./format.js";
import { ind } from "./marks.js";
import { setMode } from "./mode.js";
import { toast } from "./toast.js";

/* the card's state, the page's only: open, for which session; list: /rules's list of every finding (row: its row
   under the cursor, key: the row open); in a decide view oi is the row under the cursor, sel the picked one (-1
   none), edit the merged wording's field open; merged: the wording you edited, by conflict key; n and done count
   the conflicts of this opening for "1 of 2" and the toast */
export const rc = { open: false, sid: null, list: false, row: 0, key: null, oi: 0, sel: -1, edit: false, merged: {}, n: 0, done: 0, sending: false };
let redraw = () => {};
/* card.js's renderCard: rules.js can't import card.js (it imports this) */
export function onRulesChange(f) { redraw = f; }

const CHOICES = ["synopia", "mine", "merged"];
const NEXT = "Sessions use it from their next start.";
const code = s => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
const held = s => Boolean(s?.state?.detail?.terminal);
const undecided = f => (f?.conflicts || []).filter(c => !c.choice);
const who = c => c.kind === "user" ? "Your CLAUDE.md" : c.kind === "root" ? `The repository's ${c.name}` : `This folder's ${c.name}`;
const whoLow = c => c.kind === "user" ? "your CLAUDE.md" : c.kind === "root" ? `the repository's ${c.name}` : `this folder's ${c.name}`;
const day = at => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const and = list => list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
/* "your CLAUDE.md", "this folder's AGENTS.md", or "your CLAUDE.md and AGENTS.md" when several */
function where(cs) {
  const files = [...new Map(cs.map(c => [`${c.kind}:${c.name}`, c])).values()];
  return files.length === 1 ? whoLow(files[0]) : and(files.map(c => c.kind === "user" ? "your CLAUDE.md" : c.name));
}
const shown = s => !!s && !view && rc.open && rc.sid === s.id;
export const rulesOpen = () => shown(cur());

/* ---------- the line ---------- */
export function rulesLineHTML(s) {
  const f = harnessOf(s), open = undecided(f);
  if (!open.length || held(s) || view) return "";
  return `<div class="status rules-line" id="rules-line" role="button" aria-label="Rules differ"><b>Rules differ</b><span>${open.length === 1 ? "1 point" : `${open.length} points`} in ${esc(where(open))}</span><button class="link" id="rules-decide">Decide</button></div>`;
}

/* ---------- the card ---------- */
const mergedOf = c => rc.merged[c.key] ?? (c.choice === "merged" && c.text ? c.text : c.merged);
function optsHTML(c) {
  const rows = [["Use Synopia's", "Synopia's rule applies in Synopia sessions.", "radio"], ["Keep mine", "Your rule applies in Synopia sessions.", "radio"], ["Use a merged wording", null, "pen"]];
  return `<div class="opts">${rows.map(([l, d, sh], i) => `<button class="o${rc.sel === i ? " on" : ""}${rc.oi === i ? " focus" : ""}" data-oi="${i}"><span class="k">${rc.oi === i ? "›" : ""}</span><span class="${sh}"></span><span class="l">${l}</span><span class="d">${i === 2
    ? rc.edit ? `<input class="qa-own" id="qa-own" value="${esc(mergedOf(c))}" placeholder="The wording to use, Enter saves, Esc cancels" aria-label="Merged wording">` : code(mergedOf(c))
    : esc(d)}</span></button>`).join("")}</div>`;
}
const decideBody = c => `<p class="qt"><b>${code(c.topic)}</b></p>
  <div class="rq"><span class="rq-who">Synopia's rules</span><span class="cmd">${code(c.ours)}</span></div>
  <div class="rq"><span class="rq-who">${esc(who(c))}, line ${c.line}</span><span class="cmd">${code(c.theirs)}</span></div>
  ${c.why ? `<p class="why2">${code(c.why)}</p>` : ""}${optsHTML(c)}`;
const HINTS = `<span><kbd>j</kbd> <kbd>k</kbd> move</span><span><kbd>Space</kbd> pick</span><span><kbd>i</kbd> edit the merged wording</span><span><kbd>Enter</kbd> choose</span><span><kbd>Esc</kbd> close</span>`;
const foot = (choose = true) => `<div class="nd-foot"><span class="hint">${!choose ? `<span><kbd>Esc</kbd> close</span>` : rc.edit ? `<span><kbd>Enter</kbd> save</span><span><kbd>Esc</kbd> cancel</span>` : HINTS}</span>${choose ? `<button class="btn${rc.sel >= 0 ? " primary" : ""}" id="rules-choose"${rc.sel >= 0 ? "" : " disabled"}>Choose</button>` : ""}</div>`;
const card = (label, head, sub, prog, body, choose) => `<div class="qa-card rules-card" aria-label="${label}"><div class="nd-head rules-head"><b>${head}</b><span class="why">${sub}</span>${prog}</div><div class="qbody">${body}</div>${foot(choose)}</div>`;
const note = (body, sub = "For this session") => card("Rules", "Rules", sub, "", `<p class="rules-none">${body}</p>`, false);

/* what needs no decision: each name clash, overlap and effect, one line each */
function alsoLines(f) {
  return [
    ...(f.clashes || []).map(x => `${x.where === "user" ? "Your" : "This folder's"} ${x.what} <code>${esc(x.name)}</code> is hidden in Synopia sessions; the bundled one runs.`),
    ...(f.overlaps || []).map(o => `${esc(who(o))} line ${o.line} and Synopia's rules both say ${code(o.both.replace(/\.$/, ""))}.`),
    ...(f.effects || []).map(code),
  ];
}
const alsoHTML = (lines, top = true) => lines.length ? `<div class="rules-also${top ? "" : " first"}"><p class="rules-h">Also found, nothing to decide</p>${lines.map(l => `<p>${l}</p>`).join("")}</div>` : "";
const compared = f => (f.files || []).length
  ? `Synopia's rules compared with ${esc(and(f.files.map(whoLow)))} on ${day(Math.max(...f.files.map(x => x.at)))}` : "For this session";

/* the decide view's conflict: the open row in the list, else the first undecided one */
function current(f) {
  if (rc.list) return rc.key ? (f.conflicts || []).find(c => c.key === rc.key) || null : null;
  return undecided(f)[0] || null;
}

export function rulesCardHTML(s) {
  if (!shown(s)) return "";
  const f = harnessOf(s);
  if (held(s)) return note("This session runs in a terminal, so Synopia's rules don't reach it. Open a session Synopia runs to see its rules.");
  if (!f) return note("This Synopia runs without its bundled rules, so there is nothing to compare.");
  const busy = f.comparing || [], failed = f.failed || [];
  if (!rc.list) {
    const c = current(f);
    if (c) {
      const n = Math.max(rc.n, rc.done + undecided(f).length);
      return card("Rules differ", "Rules differ", `${esc(who(c))} and Synopia's rules disagree`, n > 1 ? `<span class="prog">${rc.done + 1} of ${n}</span>` : "", decideBody(c), true);
    }
  }
  const all = f.conflicts || [], also = alsoLines(f);
  if (!all.length) {
    if (busy.length) return note(`${ind("work")} Comparing ${esc(and(busy.map(whoLow)))} with Synopia's rules`);
    if (failed.length) return note(failed.map(x => `Couldn't compare ${esc(whoLow(x))}: ${x.reason === "quotes" ? "the reply quoted text that isn't in the file" : x.reason === "reply" ? "the reply wasn't the findings asked for" : "the call failed"}. Synopia tries again when ${x.kind === "user" ? "it next starts" : "a session of this folder next starts"}.`).join(" "));
    if (!also.length) {
      const what = (f.files || []).length ? `Synopia compared its rules with ${esc(and(f.files.map(whoLow)))} on ${day(Math.max(...f.files.map(x => x.at)))}.` : "Synopia found no rules file of yours to compare with its own.";
      return note(`No differences. ${what}`, "For this session");
    }
    return card("Rules", "Rules", compared(f), "", `<p class="rules-none">No conflicts.</p>${alsoHTML(also, false)}`, false);
  }
  if (rc.row >= all.length) rc.row = all.length - 1;
  const ans = c => c.choice === "synopia" ? "Use Synopia's" : c.choice === "mine" ? "Keep mine" : c.choice === "merged" ? "Merged wording" : "";
  const rows = all.map((c, i) => c.key === rc.key
    ? `<div class="acc open"><div class="acc-h"><span class="am cur">●</span><span class="hd">${code(c.topic)}</span></div><div class="acc-b">${decideBody(c)}</div></div>`
    : `<button class="acc${i === rc.row && !rc.key ? " focus" : ""}" data-row="${i}">${c.choice ? `<span class="am ok">✓</span>` : `<span class="am">○</span>`}<span class="hd">${code(c.topic)}</span><span class="${c.choice ? "ans" : "miss"}">${c.choice ? ans(c) : "Not decided"}</span></button>`).join("");
  return card("Rules", "Rules", compared(f), "", rows + alsoHTML(also), true);
}

/* ---------- opening, choosing ---------- */
/* the line's click and /rules: the undecided conflicts one at a time, else the list of every finding */
export function openRules() {
  const s = cur(); if (!s || view) return;
  const f = harnessOf(s), n = undecided(f).length;
  Object.assign(rc, { open: true, sid: s.id, list: n === 0, row: 0, key: null, oi: 0, sel: -1, edit: false, n, done: 0, sending: false });
  setMode("normal");
  redraw();
}
export function closeRules() { if (!rc.open) return; rc.open = false; rc.edit = false; setMode("normal", false); redraw(); }

function choose(s) {
  const f = harnessOf(s), c = f && current(f);
  if (!c || rc.sel < 0 || rc.sending) return;
  const choice = CHOICES[rc.sel], text = choice === "merged" ? mergedOf(c) : null, was = c.choice, list = rc.list;
  rc.sending = true;
  const sent = act({ t: "harness", act: "decide", key: c.key, choice, ...(text ? { text } : {}) }, {
    done: (ok, error) => {
      rc.sending = false;
      if (!ok) { if (error) toast(error); redraw(); return; }
      delete rc.merged[c.key];
      if (list) { rc.open = false; toast(was ? `Changed to ${choice === "synopia" ? "Synopia's" : choice === "mine" ? "yours" : "the merged wording"}. ${NEXT}` : `Decided. ${NEXT}`); }
      else {
        rc.done++; rc.oi = 0; rc.sel = -1;
        if (!undecided(harnessOf(cur())).length) { rc.open = false; toast(rc.n === 1 && choice === "merged" ? `Merged wording saved. ${NEXT}` : `Decided ${rc.done} of ${Math.max(rc.n, rc.done)}. ${NEXT}`); }
      }
      redraw();
    },
    refused: "Not connected to the Synopia backend, so the choice wasn't sent.",
  });
  if (!sent) rc.sending = false;
}

function startEdit() { rc.oi = 2; rc.sel = 2; rc.edit = true; redraw(); }
function stopEdit(c, value, save) {
  if (!rc.edit) return;
  rc.edit = false;
  if (save && value.trim()) rc.merged[c.key] = value.trim();
  setMode("normal", false);
  redraw();
}

/* normal-mode keys while the card is open (keys.js); true when handled */
export function rulesKeys(e) {
  const s = cur(); if (!shown(s) || !document.querySelector("#conv .rules-card")) return false; // a question card or status line has the dock
  const f = harnessOf(s), c = f && current(f), k = e.key;
  const rows = rc.list && !c ? (f?.conflicts || []).length : 0;
  if (k === "Escape") closeRules();
  else if (k === "j" || k === "ArrowDown") { if (c) rc.oi = Math.min(2, rc.oi + 1); else if (rows) rc.row = Math.min(rows - 1, rc.row + 1); redraw(); }
  else if (k === "k" || k === "ArrowUp") { if (c) rc.oi = Math.max(0, rc.oi - 1); else if (rows) rc.row = Math.max(0, rc.row - 1); redraw(); }
  else if (k === " ") { if (c) { rc.sel = rc.oi; redraw(); } }
  else if (k === "i") { if (c) startEdit(); }
  else if (k === "Enter") {
    if (c) choose(s);
    else if (rows) { const r = f.conflicts[rc.row]; rc.key = r.key; rc.oi = rc.sel = r.choice ? CHOICES.indexOf(r.choice) : 0; if (!r.choice) rc.sel = -1; redraw(); }
  }
  else return false; // any other key does what it does in the session (x, x; n; o)
  e.preventDefault();
  return true;
}

/* after card.js put the line or the card in the dock: the pointer's ways in, and the merged wording's field */
export function wireRules(s) {
  document.getElementById("rules-line")?.addEventListener("click", openRules);
  if (!shown(s)) return;
  const f = harnessOf(s), c = f && current(f);
  const conv = document.getElementById("conv");
  conv.querySelectorAll(".rules-card .o").forEach(b => b.onclick = () => { if (rc.edit) return; rc.oi = rc.sel = +b.dataset.oi; redraw(); });
  conv.querySelectorAll(".rules-card .acc[data-row]").forEach(b => b.onclick = () => { rc.row = +b.dataset.row; rulesKeys({ key: "Enter", preventDefault() {} }); });
  const btn = document.getElementById("rules-choose"); if (btn) btn.onclick = () => choose(s);
  const own = document.getElementById("qa-own");
  if (own && c) {
    own.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); stopEdit(c, own.value, true); } if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stopEdit(c, own.value, false); } });
    own.addEventListener("blur", () => stopEdit(c, own.value, true));
    own.addEventListener("click", e => e.stopPropagation());
    setMode("insert", false);
    const end = own.value.length; own.focus(); own.setSelectionRange(end, end);
  }
}
