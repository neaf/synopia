/* Dnd: dragging sessions in the sidebar (requirements R4.5, R4.6), with pointer events: native drag is
   unreliable on buttons (docs/WKWebView and AppKit.md). A drop's edges insert (blue line), the middle of a
   session not in a group makes a new group of the two, the middle of a grouped one inserts after it, the
   empty Not in a group placeholder takes it out of its group, and a gap between groups (open only while
   dragging) makes a new group of it alone; headings are no targets. A group's heading drags the whole group
   (2026-12-02): then the only targets are the places between groups, the one nearest the pointer, with the
   same blue line; Not in a group stays last and isn't dragged. A drop sends one intent (sidebar.js);
   the backend's `layout` frame then redraws the sidebar. */
import { act } from "./connection.js";
import { inOthers, aloneInGroup, titleOf, startRename, onRendered } from "./sidebar.js";

/* the drag under way: { el (the row, or the group's section), group (a group's drag), x, y, started, id, ghost, dx, dy },
   null when none (keys.js leaves the keys alone while one runs) */
export let drag = null;
let dragId = null, dragGroup = null, suppressClick = false;
const DROP = { before: "drop-before", after: "drop-after", merge: "drop-merge", into: "drop-into", gap: "drop-gap", slot: "drop-slot" };
function clearDrop() { const all = Object.values(DROP); document.querySelectorAll(all.map(c => "." + c).join(",")).forEach(e => e.classList.remove(...all)); }
/* a group's drag: the place between groups nearest the pointer, shown on the section after it (Not in a group's for
   the last); none over the sidebar's other parts, nor the two places next to the dragged group, where it already is */
function slotTarget(x, y) {
  if (!document.elementFromPoint(x, y)?.closest(".side-scroll")) return null;
  const secs = [...sideEl.querySelectorAll(".group:not(.others)")], src = secs.findIndex(s => s.dataset.group === dragGroup);
  const mid = s => { const r = s.getBoundingClientRect(); return r.top + r.height / 2; };
  let at = secs.findIndex(s => y < mid(s)); if (at === -1) at = secs.length;
  if (src === -1 || at === src || at === src + 1) return null;
  const el = at < secs.length ? secs[at] : sideEl.querySelector(".group.others");
  return el ? { kind: "slot", el, before: at < secs.length ? secs[at].dataset.group : "" } : null;
}
function dropTarget(x, y) {
  if (dragGroup) return slotTarget(x, y);
  const hit = document.elementFromPoint(x, y); if (!hit) return null;
  const row = hit.closest("#groups .row"), head = hit.closest("#groups [data-drop-group]"), gap = hit.closest("#groups .g-gap");
  if (row && row.dataset.id !== dragId) {
    const r = row.getBoundingClientRect(), f = (y - r.top) / r.height;
    if (f < .3) return { kind: "before", el: row, id: row.dataset.id };
    if (f > .7) return { kind: "after", el: row, id: row.dataset.id };
    return { kind: inOthers(row.dataset.id) ? "merge" : "after", el: row, id: row.dataset.id };
  }
  if (head) return { kind: "into", el: head, group: head.dataset.dropGroup }; // only the empty "Not in a group" placeholder
  if (gap && document.body.classList.contains("drop-gaps")) return { kind: "gap", el: gap, before: gap.dataset.gap };
  return null;
}
const newId = () => "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function drop(id, t) {
  if (t.kind === "slot") act({ t: "moveGroup", group: dragGroup, ...(t.before ? { before: t.before } : {}) });
  else if (t.kind === "into") act({ t: "moveSession", sid: id, group: t.group });
  else if (t.kind === "merge" || t.kind === "gap") {
    const group = newId();
    startRename(group); // its name field opens once the backend's layout has it
    const msg = t.kind === "merge" ? { t: "newGroup", sid: id, onto: t.id, group }
      : { t: "ownGroup", sid: id, group, name: titleOf(id), ...(t.before ? { before: t.before } : {}) }; // Esc in the name field keeps the title
    act(msg, { done: ok => { if (!ok) startRename(null); } });
  } else act({ t: "moveSession", sid: id, [t.kind]: t.id });
}

/* The gaps between groups open while a session is dragged and close after, with the sub-lines' tween (tween.js):
   the height first, then the outline fades in; the reverse to close. Keyed on the document timeline, so a render
   mid-way puts the new gaps at the same point. Instant with reduced motion. */
const TW = 150;
let gapTw = null; // { dir: 1 opens, -1 closes, t0 }
const now = () => document.timeline.currentTime ?? performance.now();
function gapTween(el) {
  if (!gapTw) return;
  const at = now() - gapTw.t0;
  if (at >= 2 * TW || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const open = { height: "32px", marginTop: "12px" }, shut = { height: "0px", marginTop: "-2px" }; // -2px takes back the dashed border
  const kf = gapTw.dir > 0
    ? [{ ...shut, opacity: 0, easing: "ease-in-out" }, { ...open, opacity: 0, offset: .5, easing: "linear" }, { ...open, opacity: 1 }]
    : [{ ...open, opacity: 1, easing: "linear" }, { ...open, opacity: 0, offset: .5, easing: "ease-in-out" }, { ...shut, opacity: 0 }];
  el.querySelectorAll(".g-gap").forEach(g => { const a = g.animate(kf, { duration: 2 * TW, fill: "both", id: "side-gap" }); a.currentTime = at; if (gapTw.dir > 0) a.onfinish = () => a.cancel(); }); // shut, it stays shut until the class goes
}
let closing = 0;
function openGaps() {
  clearTimeout(closing);
  if (aloneInGroup(dragId)) return; // already a group of its own
  document.body.classList.add("drop-gaps"); gapTw = { dir: 1, t0: now() };
  gapTween(sideEl);
}
function closeGaps(tween) {
  if (!document.body.classList.contains("drop-gaps")) return;
  const done = () => { document.body.classList.remove("drop-gaps"); gapTw = null; };
  if (!tween || matchMedia("(prefers-reduced-motion: reduce)").matches) { done(); return; }
  gapTw = { dir: -1, t0: now() }; gapTween(sideEl);
  closing = setTimeout(done, 2 * TW);
}
/* a render while dragging keeps the dragged row or group dimmed, and the gaps where their tween is */
onRendered(el => {
  gapTween(el);
  if (!drag?.started) return;
  const r = dragGroup ? [...el.querySelectorAll(".group")].find(x => x.dataset.group === dragGroup) : [...el.querySelectorAll(".row")].find(x => x.dataset.id === dragId);
  if (r) { r.classList.add("dragging"); drag.el = r; }
});
const sideEl = document.getElementById("groups");
/* a row drags its session; a group's heading (not Not in a group's, not while its name field is open) drags the group */
sideEl.addEventListener("pointerdown", e => {
  if (e.button !== 0) return;
  const row = e.target.closest(".row"), head = !row && e.target.closest(".group:not(.others) > .th");
  if (row) drag = { el: row, x: e.clientX, y: e.clientY, started: false, id: e.pointerId };
  else if (head && !head.querySelector("input")) drag = { el: head.parentElement, group: head.parentElement.dataset.group, x: e.clientX, y: e.clientY, started: false, id: e.pointerId };
});
window.addEventListener("pointermove", e => {
  if (!drag) return;
  if (!drag.started) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
    drag.started = true;
    if (drag.group) dragGroup = drag.group; else dragId = drag.el.dataset.id;
    const r = drag.el.getBoundingClientRect();
    const ghost = drag.el.cloneNode(true); ghost.classList.add("ghost"); ghost.removeAttribute("aria-current");
    ghost.querySelectorAll("[aria-current]").forEach(x => x.removeAttribute("aria-current"));
    Object.assign(ghost.style, { width: r.width + "px", left: r.left + "px", top: r.top + "px" });
    document.body.appendChild(ghost); drag.ghost = ghost; drag.dx = e.clientX - r.left; drag.dy = e.clientY - r.top;
    drag.el.classList.add("dragging"); document.body.classList.add("is-dragging");
    if (dragGroup) document.body.classList.add("drag-group"); else openGaps(); // a group's drag opens no gap
  }
  e.preventDefault();
  drag.ghost.style.left = e.clientX - drag.dx + 14 + "px"; drag.ghost.style.top = e.clientY - drag.dy + "px";
  clearDrop(); const t = dropTarget(e.clientX, e.clientY);
  if (t) t.el.classList.add(DROP[t.kind]);
  const sc = document.querySelector(".side-scroll"), sr = sc.getBoundingClientRect();
  if (e.clientY < sr.top + 30) sc.scrollTop -= 8; else if (e.clientY > sr.bottom - 30) sc.scrollTop += 8;
});
function endDrag(e, cancel) {
  if (!drag) return;
  const d = drag; drag = null;
  if (d.started) {
    const t = cancel ? null : dropTarget(e.clientX, e.clientY);
    d.ghost.remove(); clearDrop(); d.el.classList.remove("dragging"); document.body.classList.remove("is-dragging", "drag-group");
    closeGaps(t?.kind !== "gap"); // a drop in a gap: its new group takes the place
    suppressClick = true; setTimeout(() => suppressClick = false, 0);
    if (t) drop(dragId, t);
    dragId = null; dragGroup = null;
  }
}
window.addEventListener("pointerup", e => endDrag(e, false));
window.addEventListener("pointercancel", e => endDrag(e, true));
/* a drag under way has the keys (keys.js: the layer over the session keys): Esc puts the row back */
export function dragKey(e) { if (e.key === "Escape") endDrag(e, true); }
sideEl.addEventListener("click", e => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); } }, true);
