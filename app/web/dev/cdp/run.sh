#!/bin/bash
# Runs a page check over CDP against the scripted SDK (app/backend/dev/scripted-sdk.ts), in a fresh state folder.
#   app/web/dev/cdp/run.sh all     every check below, 4 at a time (SYNOPIA_CDP_JOBS): a table of check and result, the failures under it
#   app/web/dev/cdp/run.sh perf    the performance budgets, opt-in and never in `all`: stream and find with SYNOPIA_PERF=1, one at a time,
#                                  each bounding the main thread's longest task and summed work from a Chrome trace; run it on a quiet machine
#   app/web/dev/cdp/run.sh dnd     drop rules (R4.5), then a backend restart and the restored layout
#   app/web/dev/cdp/run.sh gap     the gap between groups (R4.5, 2026-12-01), light and dark: open while dragging with the tween, dashed "New group", a drop makes a group of that session alone there, its name field on the title, Esc keeps it, out of a two-session group, with shots
#   app/web/dev/cdp/run.sh grouporder  reordering groups (R4.5, 2026-12-02), light and dark: a heading drags the whole group, only the places between groups are targets (blue line and dot, no row, no gap), the third group to first kept over a reload, a click stays a click, a double-click renames, Not in a group isn't dragged, a session's drag as before, with shots
#   app/web/dev/cdp/run.sh keys    keys and modes (R9)
#   app/web/dev/cdp/run.sh menu    slash menu and model picker (R5.14, R3.7), with the invented harness plugin: its row, a typed bare name sent as `harness:` (FR-HAR-03)
#   app/web/dev/cdp/run.sh states  session states of status.ts (R8.2) on the states fixture, with shots
#   app/web/dev/cdp/run.sh earlier loading earlier items, on a long transcript generated into the temp state
#   app/web/dev/cdp/run.sh csp     the page under its CSP, the H1 payload, an injected handler blocked
#   app/web/dev/cdp/run.sh files   files changed with a Bash command's edits (R5.9), with a shot
#   app/web/dev/cdp/run.sh steps   Claude's Bash steps, foreground and background, and its Monitor folded into one line and expanded in place, no run row; the background shell's and monitor's cards opening the shell view with its crumb, a Past line for one over at once; a running Bash expanded in place, no card, its live line opening its shell view, K and J back, its result landing in the open view, other steps expanded with show all and a live update, a single step folded, every step line one line at a wide and a narrow window, the gutter marks (no selection, no click, the row's time on hover) (R5.6, R7.1, R7.2), with shots
#   app/web/dev/cdp/run.sh preview the file preview (R5.9) on a generated session pointing at a repo file, a binary and HTML, with --dry-run
#   app/web/dev/cdp/run.sh tween   sidebar sub-lines: height then fade, fade then height, no jump, guides aligned, instant with reduced motion (R8.1, R4.3)
#   app/web/dev/cdp/run.sh images  image thumbnails, the viewer and pasted images (R5.13), on made-up images generated into the temp state, with shots
#   app/web/dev/cdp/run.sh rail    the background panel's tree on the rail fixture: a subagent's own shells and monitors under it, guides, no Stop row (R7.1), a shell or monitor opened in the pane with its output (R7.2), a To review card jumping to its report (R7.1), cards from before a /clear marked reviewed and a refused mark's toast (FR-REV-01), stuck subagents read done: left over after its report, finished with no word, a step with no result (FR-BG-10), with shots
#   app/web/dev/cdp/run.sh motion  running marks always move (R8.1), the sub-line tween, reduced motion (R8.5), square marks, marks on the box and gutter (R8.6)
#   app/web/dev/cdp/run.sh extcard a question and a plan asked in another process: needs you, the read-only card, then answered (R6.8), with shots
#   app/web/dev/cdp/run.sh restore the exact UI state after a page reload and two backend restarts on the same state folder (R3.9)
#   app/web/dev/cdp/run.sh background  b, b sends foreground steps to the background (R9): the highlight, the prompt, cancel, send, not driven, with a shot
#   app/web/dev/cdp/run.sh dark    dark mode (section 11): follows the system live, the switch stored and kept over a reload, no light background left, with shots
#   app/web/dev/cdp/run.sh titles  title changes in the transcript (R5.12c): two Retitled lines in place, kept over a reload and a backend restart, with a shot
#   app/web/dev/cdp/run.sh queued  the pane as one panel and messages sent during a turn (R5, R5.5): the box as the last row under its line, the band edge whole and edge to edge, clock bands below the live line, pinned when scrolled up, the box counts them, they land with nothing moving, a send scrolls to the end only from the end, an interrupt puts one back in the box, long tokens wrap, with shots
#   app/web/dev/cdp/run.sh bang    bash mode (R5.13) and its run row (R7.1, 2026-11-26): ! enters it, Backspace leaves it, output, stderr and exit in a 3-line row with no field, the row opens the shell view, no card for an instant command and one after 3 s, Esc, Esc stops a sleep in its shell view only, a command that waits for Enter is needs you (row, red card, sidebar) and takes the Enter in the shell view's ! band, with shots
#   app/web/dev/cdp/run.sh close  x, x closes the session (R3.6, R9): the prompt and what will stop, cancel by a key, a click or a switch, close, back from the Open list in its group, with a shot
#   app/web/dev/cdp/run.sh folders  New session and Open session in any folder (R3.3, R3.11-R3.14, R9.7): n and o, the folder list, Tab, the create row, gone folders and continue as a fork, the matcher in four lists, no open session, with shots
#   app/web/dev/cdp/run.sh viewswitch  back from a subagent the view renders once (R3.9): one view message, one reset, no other range first, on the earlier transcript
#   app/web/dev/cdp/run.sh scroll  what you last saw stays put, with a "New since" line above what came (R3.9, R5.12d): away on another session, in a subagent and a shell view, the window hidden, a reload; the line between the last seen and the first unseen item, nothing moves, it stays until you leave; it follows the bottom while you look, with shots
#   app/web/dev/cdp/run.sh tables  markdown tables in a reply 1000px and 640px wide (R5.10): short cells on one line, numbers right, stated alignment, 11px, rules between rows, inside the reply or scrolling in their box, prose still wraps a long token, with shots
#   app/web/dev/cdp/run.sh copy    the copy button on a reply's code blocks (R5.10, 2026-12-01), light and dark: shown on hover at the top right, no text moved, a click copies the exact text (a stubbed clipboard), the still check for 1.5 s on a fake clock, Tab and Enter, none on your prompt's block, with shots
#   app/web/dev/cdp/run.sh stream  a long reply with three tables streamed in small deltas while the view resizes, scrolls and switches: the live line, tables while it streams, three landed, then a reload (R5.10); its main-thread budgets only under `perf`
#   app/web/dev/cdp/run.sh sendnow  f, f sends the queued messages now (R9.8): the prompt and the marked queued bands, keep them queued, one sendNow with the draft, the bands land, insert types f, silent with nothing to send; the background route's row reads "in the background", the interrupt route's struck-through "set aside" line (2026-11-26), with shots
#   app/web/dev/cdp/run.sh agenttools  Synopia's tools for agents (R3.15): a scripted session calls start_session, the permission card, the new session under the caller in its group or a new group, shown only when you look at the caller, Always allow, the step's link, with shots (also in /tmp/synopia-start-session/)
#   app/web/dev/cdp/run.sh mcp     /mcp opens the MCP panel (R5.15): statuses with their marks, Sign in waits for the browser then Connected, Sign out, Reconnect, Disable and Enable, a failed sign-in's sentence, Esc, the / menu, a terminal's session; /unknowncmd works only in a terminal (R5.16), with shots (also in /tmp/synopia-mcp/shots/)
#   app/web/dev/cdp/run.sh creds   retried requests and the credential refresh (R8.2): the retry's attempt, sentence and countdown, needs you with the sign-in expired, the guessed command, Save runs it once for the machine in a pseudo-terminal from its script's repo, shared by every waiting session, its output live, a typed line, exit 0 clears and resumes a failed turn, a later expiry in another folder runs it by itself, a failure's editable line, a relative command from the home folder, with shots
#   app/web/dev/cdp/run.sh find    find in the transcript (R5.12e, R9.9) on a generated long transcript: ⌘F in both modes, the count, Enter and Shift+Enter, ⌘G, a match in an earlier page, one in a collapsed group, Esc keeps the place, a subagent's own transcript, with a shot; its main-thread budgets only under `perf` (also in /tmp/synopia-find/)
#   app/web/dev/cdp/run.sh harness the rules line and card (R3.17, R5.17, FR-HAR-05 to -07) with an invented bundle and the scripted assessment: the grey line, the card in place, one conflict at a time, Esc, /rules, a folder's AGENTS.md never compared, your CLAUDE.md compared again at a process start, the merged wording edited, the decisions in the next process's append, /rules listing every finding and a clash, a changed decision, a question card taking the dock, dark mode, with shots
#   app/web/dev/cdp/run.sh schedule  scheduled tasks (R7.1, 2026-11-30): a still line per task in the panel's tree with its clock and its schedule in words, the sidebar's mirror, the one-shot's turn with no message of yours (the task's line in the log, Claude's reply, "Worked for"), its line gone after, none left: no panel, with shots
#   app/web/dev/cdp/run.sh detached  detached processes (R7.1, R7.2, 2026-11-30, 2026-12-01): two real `nohup … &` jobs the scripted SDK's Bash steps leave running are cards marked "detached", named by their calls, 30 s after them, with a moving mark and sidebar sub-lines; a test run's short-lived re-parented helpers and a foreground one never show; the file one's view is a read-only terminal growing with its file, the /dev/null one's says so; x, x stops one (Past: "detached, stopped"); after a backend restart the other is found again and stopped; it kills what it started, with shots
#   app/web/dev/cdp/run.sh resources  the page's idle work and memory (2026-11-30): every running mark animated as a box, never a shape inside an <svg>; the ticker touches only text that changes; the main thread's idle work bounded; a session's memory in its header, the warning line under pressure with the largest session, gone after, with a shot
#   app/web/dev/cdp/run.sh memory  the page's memory over a long day (2026-11-30): ten cycles over six long sessions (earlier pages, the subagent, a big shell's terminal, ⌘F, a long Past); the JS heap after a GC under a bound and not growing from the second cycle, nor the DOM's nodes and listeners; each visit back lands where it was, with one range shown
# SYNOPIA_CDP_THEME=dark run.sh <name|all> runs any check with the system appearance dark (the page follows it).
# Each run starts its own headless Chrome (its own profile, a debugging port Chrome picks) and its own backend
# (a port it picks), so runs in parallel and the app you have open never meet; both stop on exit, Ctrl-C
# included. Prints "N/M pass" and the failures; exits nonzero on a failure.
set -uo pipefail
# never a Synopia session's mark on a check's processes: run from inside one, they'd show as its detached runs
unset SYNOPIA_SESSION
here="$(cd "$(dirname "$0")" && pwd)"
SUITES=(dnd gap grouporder keys menu states earlier csp files steps preview tween images rail motion extcard restore background dark close titles queued bang viewswitch folders tables copy scroll stream agenttools sendnow mcp creds find harness schedule detached resources memory)
name="${1:-}"

# Each run's time limit in seconds: past it the run stops its check and its teardown runs, and it fails with
# "FAIL timeout", so one hang can't stall the whole run. 180 s for a check; a check that runs past about 2 minutes on
# a loaded machine gets its own limit here (docs/Page checks.md "Time limits").
limitOf() {
  case $1 in
    detached|memory) echo 600 ;;
    creds|find|harness|mcp|schedule|resources|bang) echo 360 ;;
    *) echo 180 ;;
  esac
}

if [ "$name" = all ]; then
  logs="$(mktemp -d "${TMPDIR:-/tmp}/synopia-cdp-all.XXXXXX")"
  failed=0; fails=""
  # SYNOPIA_CDP_JOBS suites at a time (default 4): each run has its own Chrome, backend and state
  jobs="${SYNOPIA_CDP_JOBS:-4}"
  # one suite: its run stops itself at its limit; one that doesn't (stuck in a step a signal waits for) is
  # SIGKILLed 60 s later, and whatever still names its state or profile folder (its backend, its Chrome) with it
  one() {
    local s=$1 dirs="$logs/$s.dirs" lim; lim=$(( $(limitOf "$1") + 60 ))
    SYNOPIA_CDP_DIRS="$dirs" "$here/run.sh" "$s" > "$logs/$s.log" 2>&1 & local p=$!
    ( exec 2>/dev/null; sleep "$lim" && kill -0 "$p" || exit 0
      echo "FAIL timeout: killed past ${lim}s" >> "$logs/$s.log"; kill -9 "$p" 2>/dev/null
      while read -r d; do [ -n "$d" ] && pkill -9 -f -- "$d" 2>/dev/null; done < "$dirs" ) & local w=$!
    # the whole run stopped: this run's teardown first, and no watchdog left sleeping
    trap 'kill -TERM "$p" 2>/dev/null; wait "$p"; pkill -P "$w" 2>/dev/null; kill "$w" 2>/dev/null; exit 130' INT TERM
    wait "$p"; echo $? > "$logs/$s.code"
    pkill -P "$w" 2>/dev/null; kill "$w" 2>/dev/null; wait "$w" 2>/dev/null
  }
  trap 'pkill -TERM -P $$; wait; exit 130' INT TERM
  for s in "${SUITES[@]}"; do
    while [ "$(jobs -rp | wc -l)" -ge "$jobs" ]; do sleep 0.2; done
    one "$s" &
  done
  wait
  printf '%-10s %s\n' check result
  for s in "${SUITES[@]}"; do
    code="$(cat "$logs/$s.code" 2>/dev/null || echo 1)"
    pass=0; total=0
    while read -r a b; do pass=$((pass + a)); total=$((total + b)); done < <(sed -n 's/^\([0-9]*\)\/\([0-9]*\) pass$/\1 \2/p' "$logs/$s.log")
    if [ $code -eq 0 ] && [ "$total" -gt 0 ] && [ "$pass" -eq "$total" ]; then r="pass $pass/$total"
    else
      failed=1; r="FAIL $pass/$total"; [ $code -ne 0 ] && [ "$pass" -eq "$total" ] && r="$r (exit $code)"
      f="$(grep -E '^FAIL|Error|error:' "$logs/$s.log" | head -8)"; [ -n "$f" ] || f="$(tail -5 "$logs/$s.log")"
      fails="$fails$s:"$'\n'"$(sed 's/^/  /' <<<"$f")"$'\n'
    fi
    printf '%-10s %s\n' "$s" "$r"
  done
  [ -n "$fails" ] && printf '\n%s' "$fails"
  echo "logs: $logs"
  exit $failed
fi
# the perf mode: the suites with budgets, one after another (a task's duration grows with the machine's load, so
# never beside other suites), each with its main-thread readings; the load before it, to read them by
if [ "$name" = perf ]; then
  failed=0
  echo "load $(sysctl -n vm.loadavg)"
  for s in stream find; do
    out="$(SYNOPIA_PERF=1 "$here/run.sh" "$s" 2>&1)" || failed=1
    printf '%s: %s\n' "$s" "$(grep -E '^[0-9]+/[0-9]+ pass$' <<<"$out" | tail -1)"
    grep -E '^(main thread|FAIL)' <<<"$out" | sed 's/^/  /'
  done
  exit $failed
fi
case " ${SUITES[*]} " in *" $name "*) ;; *) echo "usage: run.sh all|perf|${SUITES[*]// /|}" >&2; exit 2 ;; esac

fix="$(cd "$here/../../../backend/test/fixtures/claude" && pwd)"
[ "$name" = states ] && fix="$fix-states"
[ "$name" = rail ] && fix="$fix-rail"
state="$(mktemp -d "${TMPDIR:-/tmp}/synopia-cdp-state.XXXXXX")"
profile="$(mktemp -d "${TMPDIR:-/tmp}/synopia-cdp-chrome.XXXXXX")"
# under run.sh all: the folders a process of this run names, for a sweep if this run has to be SIGKILLed
[ -n "${SYNOPIA_CDP_DIRS:-}" ] && printf '%s\n' "--state-dir $state" "--user-data-dir=$profile" > "$SYNOPIA_CDP_DIRS"

# teardown: only this run's backend (its latest pid, after restarts) and this run's Chrome and its helpers, then
# any process still naming this run's state folder (a backend a check started, one left by a failed restart)
stopPid() { local p=$1; [ -n "$p" ] || return 0; kill "$p" 2>/dev/null || return 0; for _ in $(seq 50); do kill -0 "$p" 2>/dev/null || return 0; sleep 0.1; done; kill -9 "$p" 2>/dev/null; }
check=""; dog=""
cleanup() {
  trap '' INT TERM # a second signal (Ctrl-C twice, the time limit) never cuts the teardown short
  [ -n "$dog" ] && { pkill -P "$dog" 2>/dev/null; kill "$dog" 2>/dev/null; }
  stopPid "$check"
  stopPid "$(cat "$state/pid" 2>/dev/null)"
  pkill -9 -f -- "--state-dir $state" 2>/dev/null
  # jobs a check started to outlive its backend (detached's `nohup` jobs): each pid, and what runs under it
  while read -r j; do [ "${j:-0}" -gt 1 ] 2>/dev/null && { pkill -9 -P "$j" 2>/dev/null; kill -9 "$j" 2>/dev/null; }; done < <(cat "$state/jobs.pids" 2>/dev/null)
  stopPid "$(cat "$profile/pid" 2>/dev/null)"
  pkill -9 -f -- "--user-data-dir=$profile" 2>/dev/null
  rm -rf "$profile"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
# its time limit (limitOf): a TERM to this run, so the teardown above runs
limit="${SYNOPIA_CDP_LIMIT:-$(limitOf "$name")}"
# (only a sleep that ran out goes on: one the teardown killed ends the watchdog)
( exec 3>&2 2>/dev/null; sleep "$limit" && { echo "FAIL timeout: $name ran past ${limit}s" >&3; kill -TERM $$; } ) & dog=$!

if [ "$name" = viewswitch ]; then fix="$state/claude"; node "$here/earlier.mjs" make "$fix" || exit 1; fi
if [ "$name" = earlier ] || [ "$name" = images ] || [ "$name" = background ] || [ "$name" = close ] || [ "$name" = titles ] || [ "$name" = queued ] || [ "$name" = bang ] || [ "$name" = folders ] || [ "$name" = scroll ] || [ "$name" = stream ] || [ "$name" = agenttools ] || [ "$name" = sendnow ] || [ "$name" = mcp ] || [ "$name" = creds ] || [ "$name" = find ] || [ "$name" = harness ] || [ "$name" = schedule ] || [ "$name" = detached ] || [ "$name" = memory ]; then fix="$state/claude"; node "$here/$name.mjs" make "$fix" || exit 1; fi
dry=(); if [ "$name" = preview ]; then fix="$state/claude"; dry=(--dry-run); node "$here/preview.mjs" make "$fix" || exit 1; fi
# the menu check runs with the invented harness plugin (FR-HAR-03): its skill's row, and a typed bare name sent as it
[ "$name" = menu ] && dry=(--harness "$(cd "$here/../../../backend/test/fixtures/harness" && pwd)")
# the harness check's bundle: the invented fixture with rules of its own, written by its make beside the tree
[ "$name" = harness ] && dry=(--harness "$state/harness")
if [ "$name" = extcard ]; then node "$here/extcard.mjs" make "$fix-ext" "$state/claude" || exit 1; fix="$state/claude"; fi
if [ "$name" = steps ]; then node "$here/steps.mjs" make "$fix" "$state/claude" || exit 1; fix="$state/claude"; fi
# the scripted SDK writes to the transcripts as a CLI would: never to a tracked fixture tree
if [ "$fix" != "$state/claude" ]; then cp -R "$fix" "$state/claude" || exit 1; fix="$state/claude"; fi
# the rail check's shells write their output under this run's state folder (made up, R7.2)
if [ "$name" = rail ]; then node "$here/rail.mjs" make "$fix" "$state/tasks" || exit 1; fi

# the made-up sessions' sandbox folders under /tmp exist, as a real session's folder does (a missing one reads
# "Folder gone", R3.11); the folders check keeps its gone one gone
[ "$name" = folders ] || node "$here/sandboxes.mjs" "$fix" || exit 1
SYNOPIA_CHROME_PORT="$("$here/chrome.sh" "$profile")" || exit 1
export SYNOPIA_CHROME_PORT
port=0 # the backend picks a free port; a restart reuses it
start() { "$here/backend.sh" "$port" "$state" --claude-dir "$fix" --sdk-script "$fix/sdk-script.json" ${dry[@]+"${dry[@]}"} >/dev/null || exit 1; port="$(sed -n 's/^http:\/\/127.0.0.1:\([0-9]*\)\/.*/\1/p' "$state/url")"; }
stop() { stopPid "$(cat "$state/pid")"; }
start
# the check runs as a waited child, so a signal runs the teardown at once (and stops the check too)
runCheck() { node "$@" & check=$!; wait $check; local c=$?; check=""; return $c; }
runCheck "$here/$name.mjs" "$(cat "$state/url")" "$state" "$fix"; code=$?
case $name in
  menu) echo "picker shot: $state/menu-picker.png" ;; earlier) echo "link shot: $state/earlier-link.png" ;;
  states) echo "shots: $state/states-*.png" ;; files) echo "shot: $state/files-changed.png" ;; steps) echo "shots: $state/steps*.png" ;;
  gap|grouporder|extcard|preview|images|rail|background|dark|close|titles|queued|bang|folders|tables|copy|scroll|agenttools|sendnow|mcp|creds|find|harness|schedule|detached|resources) echo "shots: $state/$name-*.png" ;;
esac
if [ "$name" = dnd ]; then stop; start; runCheck "$here/dnd.mjs" "$(cat "$state/url")" "$state" after-restart || code=1; fi
# the detached check's second phase, always: the job left running is found again after the restart, and it kills what it started
if [ "$name" = detached ]; then stop; start; runCheck "$here/detached.mjs" "$(cat "$state/url")" "$state" "$fix" after-restart || code=1; fi
exit $code
