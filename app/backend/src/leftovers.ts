// A subagent left with work the CLI still lists (R7.1, R8.2, FR-BG-10, 2026-12-01; the user: "fix in Synopia what
// we can"). A background subagent that handed its report back can keep ending its turn "waiting on its own
// background work" for hours, because the CLI's task bookkeeping still lists shells or monitors of its own whose
// processes are gone (docs/Claude Code transcripts.md, "A subagent left with work the CLI still lists"). The one
// owner of the finding that none of them runs:
// - Transcript.leftovers names each such subagent (its report sent, its latest notification "waiting", tasks of
//   its own with no end) and its tasks. Only then, every EVERY_MS, one `ps` listing (macos.ts procCommands) is
//   walked from the session's process (its Claude Code: Synopia's, or the terminal's that holds it) with reap.ts's
//   tree reader.
// - A task's process is a member of that tree whose arguments hold the task's command, compared with quotes,
//   backslashes and runs of white space taken out (the CLI runs it as `zsh -c '… eval '<command>' …'` with its
//   quotes escaped, and `ps` shows a tab or newline as `\ooo`), and that started within START_SLACK_MS of the
//   task's start. One whose command matches at another time counts too: a match keeps it running.
// - A task that can't be matched (no command: a WebSocket monitor runs in the CLI itself; no process known for
//   the session; `ps` failed) has ended only by the fallback: the report went back QUIET_MS ago and nothing of
//   it happened since (no tool call, no monitor event). QUIET_MS is 30 minutes: the Monitor tool's longest
//   deadline, so no monitor still runs on its own deadline then, and a report sent that long ago means the
//   subagent's work for its caller is over.
// - With none of its tasks running, Transcript.setLeftover makes it done and its tasks "ended" (still stoppable:
//   stopTask closes the CLI's bookkeeping). A match found later, a tool call, a resume or an end undoes it.
// Reads only; signals nothing. Logs changes only.
import { procCommands, startMs, unvis } from './macos.ts';
import type { CmdRow } from './macos.ts';
import { treeOf } from './reap.ts';
import type { Background } from './transcript.ts';
import type { Log } from './log.ts';

export const EVERY_MS = 15_000;
export const START_SLACK_MS = 10_000;
export const QUIET_MS = 30 * 60_000;

export type Leftover = { agent: string; since: string; quiet: string; tasks: Background[] };
export type LeftoverOptions = {
  ids: () => string[]; // the open sessions
  leftovers: (sid: string) => Leftover[];
  set: (sid: string, agent: string, at: number | null) => void;
  root: (sid: string) => number | null; // the session's Claude Code pid, null with none known
  list?: () => Promise<CmdRow[] | null>;
  now?: () => number;
  everyMs?: number; // 0: no timer (tests call check)
  log?: Log;
};

// A command as compared: no quotes or backslashes, white space as one space.
export const flat = (s: string): string => unvis(s).replace(/['"\\]/g, '').replace(/\s+/g, ' ').trim();

// The member of the session's tree that is the task's process (one that started near the task first), null with
// none, undefined when the task has no command to match by.
export function processOf(task: Pick<Background, 'command' | 'start'>, members: CmdRow[]): CmdRow | null | undefined {
  const cmd = flat(task.command);
  if (!cmd) return undefined;
  const at = task.start ? Date.parse(task.start) : NaN;
  const hits = members.filter((m) => flat(m.command).includes(cmd));
  return hits.find((m) => Math.abs(startMs(m.start) - at) <= START_SLACK_MS) ?? hits[0] ?? null;
}

// Whether a leftover subagent's tasks all have ended: `members` the session's tree (null unknown), `now` in ms.
export function allEnded(l: Leftover, members: CmdRow[] | null, now: number): boolean {
  const quiet = now - Date.parse(l.quiet) >= QUIET_MS;
  return l.tasks.every((b) => {
    const p = members ? processOf(b, members) : undefined;
    return p === undefined ? quiet : p === null;
  });
}

export class Leftovers {
  private o: LeftoverOptions;
  private timer: NodeJS.Timeout | null = null;
  private checking: Promise<void> | null = null;
  private found = new Map<string, number>(); // `${sid} ${agent}` -> when its work was found ended

  constructor(o: LeftoverOptions) {
    this.o = o;
  }

  start(): void {
    const ms = this.o.everyMs ?? EVERY_MS;
    if (ms > 0 && !this.timer) { this.timer = setInterval(() => void this.check(), ms); this.timer.unref?.(); }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // One look; looks don't overlap. Lists processes only when some subagent is left so.
  check(): Promise<void> {
    if (!this.checking) this.checking = this.once().finally(() => { this.checking = null; });
    return this.checking;
  }

  private async once(): Promise<void> {
    const now = (this.o.now ?? Date.now)();
    const work = this.o.ids().map((sid) => ({ sid, left: this.o.leftovers(sid) }));
    const seen = new Set<string>();
    if (work.some((w) => w.left.length)) {
      const rows = await (this.o.list ?? (() => procCommands()))();
      for (const { sid, left } of work) {
        if (!left.length) continue;
        const root = this.o.root(sid);
        const members = rows && root ? treeOf(rows, root, false) : null;
        for (const l of left) {
          const key = `${sid} ${l.agent}`;
          seen.add(key);
          const ended = allEnded(l, members, now);
          if (ended && !this.found.has(key)) {
            this.found.set(key, now);
            this.o.log?.('leftovers.ended', { tasks: l.tasks.length, matched: members !== null });
          } else if (!ended && this.found.has(key)) {
            this.found.delete(key);
            this.o.log?.('leftovers.running', { tasks: l.tasks.length });
          }
          this.o.set(sid, l.agent, this.found.get(key) ?? null);
        }
      }
    }
    for (const key of [...this.found.keys()]) { // no longer left so: its own state says what it is
      if (seen.has(key)) continue;
      this.found.delete(key);
      const [sid, agent] = key.split(' ');
      this.o.set(sid, agent, null);
    }
  }
}
