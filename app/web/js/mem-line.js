/* The memory warning line above the session list (2026-11-30, the resource plan, option C): while the backend says
   memory is under pressure (resources.ts, the `memory` frame state.js keeps), one line with what the sessions use
   and the largest one; gone when the pressure ends. Still, like every line that doesn't run. */
import { bytes, esc } from "./format.js";
import { memory, store } from "./state.js";

export function renderMemLine() {
  const el = document.getElementById("mem-low");
  if (!el) return;
  el.hidden = !memory.low;
  if (!memory.low) { el.textContent = ""; return; }
  const big = memory.sid && store.sessions.get(memory.sid);
  el.innerHTML = `Memory is low: sessions use ${esc(bytes(memory.total))}.${big && memory.bytes ? ` Largest: <span class="t">${esc(big.title)}</span>, ${esc(bytes(memory.bytes))}.` : ""}`;
}
