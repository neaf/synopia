/* A row of text that acts on a click (a `!` command's row opening its shell view, a subagent's or shell's row or
   card, a Files changed row) acts only on a plain click (R5.13, 2026-12-03): a drag that selected text in it, or a
   double or triple click that selects a word or a line, leaves the view where it was, so its text can be copied.
   A mouse click waits out the double-click time first; a click with no mouse behind it (a key, `el.click()`,
   detail 0) acts at once. */
const DOUBLE_MS = 300;
let pending = null;

const cancel = () => { clearTimeout(pending); pending = null; };
/* the selection holds text inside el */
const selectedIn = el => { const s = getSelection(); return !!s && !s.isCollapsed && s.containsNode(el, true); };

/* runs fn for a plain click on el; false when the click only selected text */
export function plainClick(e, el, fn) {
  cancel();
  if (e.detail > 1 || selectedIn(el)) return false;
  if (e.detail === 0) { fn(); return true; }
  pending = setTimeout(() => { pending = null; if (!selectedIn(el)) fn(); }, DOUBLE_MS);
  return true;
}
/* the second press of a double click */
document.addEventListener("mousedown", e => { if (e.detail > 1) cancel(); }, true);
