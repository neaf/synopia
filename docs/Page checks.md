# Page checks

How Synopia's automated checks run, and the browser and test-runner facts they depend on. The automated checks are the contract: no manual checklist exists. Sources: code in `app/check.sh`, `app/web/dev/`, and the commits named below.

## Commands

| Command | Runs |
|---|---|
| `app/check.sh` | backend unit tests, `swiftc -typecheck` of the shell, `node --check` of every page script and the page unit tests (`node --test app/web/test/*.test.js`); one pass or fail line each |
| `app/check.sh --page` | the above, then `run.sh all` (39 suites); four pass lines |
| `app/web/dev/cdp/run.sh <suite>` | one page suite; the list and what each covers is at the top of `run.sh` |
| `app/web/dev/cdp/run.sh all` | every suite, 4 at a time (`SYNOPIA_CDP_JOBS`), a table of suite and result in suite order, failures under it; each suite's full output stays in the folder it prints |
| `app/web/dev/cdp/run.sh perf` | the performance budgets, opt-in and never in `all` or `--page`: `stream` and `find` with `SYNOPIA_PERF=1`, one at a time, the load first (below, "Performance budgets") |
| `SYNOPIA_CDP_THEME=dark app/web/dev/cdp/run.sh <suite>` | the suite with the system appearance dark |
| `app/dev.sh --script` | the backend on the scripted SDK over a copy of the fixture tree below (`--claude-dir <tree>` for another), for looking at the page by hand; prints the URL to open |
| `app/web/dev/compare.sh` | screenshots of `prototype/app.html` and the port side by side in `/tmp/synopia-compare/shots/` |

- Each `run.sh` run starts its own headless browser (a temp `--user-data-dir`, `--remote-debugging-port=0`, the port read from `DevToolsActivePort`) and its own backend (`--port 0`, the port read from the ready line) on a fresh state folder. A `trap` stops both on exit, Ctrl-C and a timeout too, and only its own: its pids, then anything still naming its `--state-dir` or `--user-data-dir`. So two runs, other agents' runs and an open app never share anything, and no `main.ts` outlives its run.

### Time limits

- Every suite has a time limit (`limitOf` in `run.sh`): 180 s, or its own for a suite that runs past about 2 minutes on a loaded machine (`detached` and `memory` 600 s; `bang`, `creds`, `find`, `harness`, `mcp`, `resources` and `schedule` 360 s). Past it the run prints `FAIL timeout: <suite> ran past N s`, stops its check and runs its teardown. Under `run.sh all` a run still there 60 s later is SIGKILLed, and so is whatever names its state or profile folder. So one hang fails one suite and never stalls the whole run. `SYNOPIA_CDP_LIMIT=<s>` overrides it for one run.
- A suite that grows past about 2 minutes gets its own limit in `limitOf` in the same change. A limit is a guard against a hang, not a wait: never raise one to make a slow check pass; make the check wait on what it needs (`c.until`).
- The machine's load shows in every suite's time: at a load average around 30 (other sessions' builds and checks) `detached` and `memory` take 3 to 10 minutes and the full run 20 minutes or more. Note `sysctl -n vm.loadavg` with a run's result.
- A run prints `N/M pass`, the failures and where its shots are. Its exit code is the result: 0 only when every check passed and at least one ran.
- The backend under the suites runs the real Sessions, status, writer and menu code on the scripted SDK (below), over a copy of `app/backend/test/fixtures/claude/` in the run's state folder with its `sdk-script.json`: a multi-select question (`#22222222`), a permission with an "Always allow" suggestion (`#33333333`), a plan (`#55555555`), a working session with subagents and a stream preview (`#44444444`), an idle session with diffs whose process gives the menu (`#11111111`). `run.sh` passes `--claude-dir <tree> --sdk-script <tree>/sdk-script.json`, `--dry-run` for `preview`, and `--harness app/backend/test/fixtures/harness` for `menu` (the invented plugin: the scripted SDK lists its skill as `harness:greet`, and the check sends a typed `/greet` as it).
- `states` and `rail` use copies of the trees `claude-states` and `claude-rail`; `rail.mjs make` adds its made-up sessions to the copy, and its /clear session to the copy's script. `earlier`, `viewswitch` (through `earlier.mjs make`), `images`, `background`, `close`, `titles`, `queued`, `bang`, `folders`, `preview`, `extcard`, `steps`, `scroll`, `agenttools`, `sendnow`, `mcp`, `find`, `schedule` and `detached` write their own tree and script into the run's state folder first (`node <suite>.mjs make …`, called by `run.sh`; `helpers.mjs` `writeScript`, `running`, `terminal`). `items` also writes its made-up ledger to `/tmp/synopia-items/shop/.ai-notes/checkout-m2/open-items.md`, the folder its records name, and rewrites it twice (the second time with an item Synopia found, for `d` and Undo); `waiting` writes its two ledgers under `/tmp/synopia-waiting/`.
- Page hooks: `?agent=<id>` opens a subagent, `&open=1` expands the last diff. `rail.mjs` and `restore.mjs` use them.

### No wall-clock assertions in `--page`

A suite under `run.sh all`, so under `app/check.sh --page`, never asserts how long something took on the machine's clock: 4 suites run at once beside other sessions' builds and checks, and at a load average of 5 to 30 a timer fires late and a task runs long with no bug. On 2026-12-03 four such checks failed in most full runs at a load average of about 5: `copy` ("still shows the check at 1.3 s", a `sleep`), `queued` ("a few frames between" in 900 ms of a smooth scroll), `stream` (an evaluate's round trip under 500 ms) and `find` (no long task over 200 ms). Assert what the page decided instead:
- A timer's effect: a fake clock of the page's timers. `helpers.mjs` `CLOCK` (used by `copy` and `bang`) puts the check's own `setTimeout` and `clearTimeout` on the page (a check's global, removed after), `tick(ms)` runs the callbacks due in order, `restore()` hands the rest back to the real timers: "still at 1.3 s, back at 1.5 s" on the page's 1.5 s timer.
- An animation: the page's request and the frames by a count. `queued.mjs` `SAMPLE` reads the log's `scrollTo` calls (smooth or not) and each `scrollTop` set while the log was off its end (a jump), through the element's own `scrollTo` and `scrollTop` for the sample, and samples `requestAnimationFrame` until the log kept still for 10 frames (at least 20, at most 600). "Smooth" is a smooth `scrollTo`, no jump, never back, at the end; how many frames Chrome draws on the way is the machine's speed, so it is printed, not asserted.
- A tween's start: read in the task of the change, where the timeline hasn't moved (`tween.mjs` `at0`), not at the first frame, which a loaded machine draws late and already into the tween. An animation's phase: wait until it has a `startTime` (`motion.mjs`), not a guessed sleep. `tween` samples its frames with the timeline slowed to 0.1 (`Animation.setPlaybackRate`), so "over several frames" holds at a few frames a second.
- A run's length: what the page shows for it ("Stopped after 2s", `bang.mjs`), not the check's clock.
- A state that comes and goes (an outbox entry that lands, then leaves): read from every frame the server sent since `spy()` (`received('session')`) and from each sampled frame, not at one moment.
- `c.until(expr, ms)` stays: its `ms` is a hang guard, not an assertion.

### Performance budgets: `run.sh perf`

The budgets live in an opt-in mode outside `--page`: `run.sh perf` runs `stream` and `find` with `SYNOPIA_PERF=1`, one after the other and never beside another suite, after a line with the load. Without `SYNOPIA_PERF` the two suites check only behaviour. Run it on a quiet machine, and read its result with the load it prints.
- The measure: `c.trace()` (`cdp.mjs`) sets `Emulation.setCPUThrottlingRate {rate: 1}`, records a Chrome trace (`devtools.timeline`) until its `stop()`, and sums the renderer main thread's outermost `RunTask` events (a task run inside another counts once): `{total, longest, tasks, span, inLongest}` in ms, `inLongest` the three longest events inside the longest task. A task's duration includes the time its thread waited for a core, so it grows with the load.
- The budgets: no main-thread task over 200 ms (a hang you feel), and the summed work with margin over what it measured: `stream` 16 s while it streams and 1.5 s at the reload, `find` 8 s. Measured 2026-12-03, each suite alone but at a load average of 16 from other sessions (no quieter moment came): `stream` 11.4 s of work in a 13 s trace, its longest task 195 ms; the reload 0.46 s, 117 ms; `find` 3.6 s in 5.2 s, its longest task 439 ms (`FunctionCall 436, Layout 204`: loading its earlier pages), so `find` failed its 200 ms there. Lower the budgets after a run on a quiet machine.
- While it streams the page's main thread is busy most of the trace: the first thing to look at if `stream` fails on a quiet machine.
- A failure names the longest task's parts (`inLongest`), as above.

## The scripted SDK

`app/backend/dev/scripted-sdk.ts`, loaded by `main.ts` only with `--sdk-script <file>` (which needs `--claude-dir`). The SDK facts it reproduces are in docs/Agent SDK.md, "The scripted SDK". The script is `<tree>/sdk-script.json`; a missing file is an empty script.

| Field | Meaning |
|---|---|
| `home` | `~` in paths shown (the fixtures use `/Users/fixture`) |
| `menu` | `{commands, models}` in the SDK's `SlashCommand` and `ModelInfo` shapes: what a process and the menu probe answer (a query's `plugins` add their skills' rows, and its `skillOverrides` drop the rows turned `off`) |
| `writer` | `{title?, now, waiting?}`: the writer's reply, one for every session; without `title` each call keeps the session's current one (the `states` script says `waiting`, 2026-11-30). Without it every writer call fails and nothing is written |
| `assess` | `{reply, ms}`: the rules assessment's reply (`assess.ts`, told apart from the writer by its system prompt) after `ms`; the same reply for every file, so a finding whose quotes aren't in the file compared is dropped as a real one would be. Without it every assessment fails. Only with `--harness` (the `harness` check writes its bundle beside the tree) |
| `onSend` | steps for a message that starts a turn, in sessions with no `onSend` of their own |
| `sessions.<id>.state` | seeded into a fresh state folder: `status` and `ago` (ms), `cwd` (the open entry's folder, else the records'), `endedAgo` (Synopia's last process for it ended then: a tool or ask it left reads as stopped) |
| `sessions.<id>.start` | its process starts at load, with no message (`Sessions.startIdle`, test-only, no folder check), as a resumed session waiting for input |
| `sessions.<id>.steps` | played once, when its first process starts in this daemon |
| `sessions.<id>.onSend` | played on each message that starts a turn |
| `mcp` | `{servers: [{name, status, kind, scope}], loginMs, pendingMs, failLogin}`: the MCP servers every query reports, and the pretend `claude mcp login` (R5.15; docs/Agent SDK.md, "MCP servers: status, sign-in") |
| `mcp` | `{servers: [{name, status, kind, scope}], loginMs, pendingMs, failLogin}`: the MCP servers every query reports, and the pretend `claude mcp login` (R5.15; docs/Agent SDK.md, "MCP servers: status, sign-in") |

A step has one or more of: `call` (a call of one of Synopia's own tools, `{tool, input, toolUseId}`: the records the CLI writes, `canUseTool`, then the tool itself; the next step waits for it), `message` (an SDK message the query yields; `session_id` and `uuid` filled in), `ask` (a `canUseTool` call: `tool`, `input`, `id` the request id, `toolUseId`, `suggestions`, `agentId`; the next step waits for its answer), `append` (records written to the transcript), `send` (a message you send, through `Sessions.send`), `retry` (a request the CLI retries, `{attempt, max, delayMs, status, error, text, credential?}`: the `system/api_error` record, then the `api_retry` message; 2026-11-26), `crons` (the scheduled tasks `[{id, schedule, recurring, prompt}]` the query's Stop hooks get as `session_crons`, as at a main turn's end; 2026-11-30), `bash` (a real `/bin/sh -c <text>` in the query's cwd with the query's `env`, the session's mark included, waited for as Claude's Bash call is, with the SDK's `tool_use` before it and `tool_result` after it as the CLI yields them, so the detached scan looks at once; what it leaves running with `nohup … &` is a detached process, 2026-11-30; since 2026-12-01 also their transcript records, with the step's `description` in the input, and the shell leads its own process group as the CLI's does, so a leftover is tied to its call), plus `after` (ms after the step before) and `ago` (ms: the step plays in the past).
- The clock: while a step with `ago` plays, Sessions' clock reads that much earlier, so a status, a card's `since` or a stale timer starts in the past. Steps play one at a time across sessions, each handled before the clock moves back.
- A check that injects a `session` frame to change a status sends the whole `state` the backend would (`background.mjs`, `tween.mjs`): the page derives nothing from `status`.
- Seeding: a state folder whose `state.json` has no `open` list gets every `projects/*/<id>.jsonl` of the tree in id order, each with the script's status, else "your turn" since its last record. Fields already there stay (titles.mjs writes `written` first). A restart on the same folder seeds nothing and plays the steps again.
- Terminals: every `<tree>/sessions/<pid>.json` is a live Claude Code that isn't Synopia's, in a terminal (`entrypoint: cli`, `helpers.mjs` `terminal`) or another app's SDK child (`entrypoint: sdk-ts`, `helpers.mjs` `elsewhere`); its process is never asked. A fixture session whose transcript runs in another process needs such a file: with none, the session is free and what its transcript runs reads ended (`claude-states/sessions/`, and the `make` steps of `background`, `extcard`, `items`, `rail`, `steps`). A take-over's signal is logged as `scripted.kill` and the pretend CLI exits. Nothing real is signalled and no login shell runs.
- What reads as whose: a session with its own process is `driven` (`state.driven`); one a terminal holds, or whose turn or question the transcript alone shows (no process of Synopia's), is not (`status.ts` `detail.external`). A transcript turn left open with recent records reads as another process's: a "driven, idle" session of a check has `start: true`.
- Folders (R3.11): a session whose folder is missing reads "Folder gone" and has no message field. Folders under the script's `home` count as there without a stat (`Scripted.pretendFolder`, through `Sessions` `pretendFolder`), and `run.sh` makes the `/tmp/…` folders the tree's records name (`sandboxes.mjs`) for every suite but `folders`, which keeps its gone folder (`/tmp/synopia-folders/dev/demo-app.billing`) missing. `folders.mjs make` also writes the run's `state.json` with one open session, so the other three are past sessions for the Open list.
- Forks: a query with `resume` and `forkSession` gets a new id and a copy of the old transcript under the new cwd's project folder; a process that took only `shouldQuery: false` context still sends `system/init`.
- Real processes (2026-11-30): `detached`'s `bash` steps leave two `nohup` jobs running (`sleep 600` and a loop writing a line a second to the run's state folder, at most 10 min), each from its own Bash call, 3 s apart (a start window is whole seconds). A third call (2026-12-01) is a test run whose double-forked `/bin/sleep 6` and `sh -c 'sleep 8'` re-parent to launchd while it runs and exit within the 30 s minimum life: the check watches every run the page shows, four times a second, and fails if one of them ever does. The jobs show only 30 s after their calls, so the first phase takes about 45 s. `run.sh` always runs its second phase after a backend restart, which stops one with x, x and SIGKILLs every process with the check's made-up session's mark and every pid it saw. It needs `ps -E` to show environments, which a sandboxed shell (the Bash tool's) doesn't (docs/macOS.md); 2026-12-02 an agent's shell showed none with the sandbox off too, so there it fails "the two `nohup` jobs reach the page". Each job's step writes its pid to `<state>/jobs.pids`, and `run.sh`'s teardown SIGKILLs those and their children, so a failed or cut-short run leaves no job behind (the mark alone found none there).
- The script writes to the tree's transcripts as a CLI would, so `run.sh`, `dev.sh --script` and the backend tests run on a copy.

## Comparing with the prototype

`compare.sh` starts `dev.sh --script` on a temp state folder, builds `transcripts.js` and `menu.js` for a temp copy of `prototype/app.html` from the same fixtures (`build-proto-fixture.ts`: the backend's Transcripts, Publisher and Sessions on the scripted SDK in one process, one page viewing each conversation, and the page's `card.js`), and screenshots both at 1280 by 820 with reduced motion. States: waiting (question card), permission, plan, busy (subagent wave), diff, agent (subagent view). It never touches `prototype/transcripts.js`.

Expected differences, all deliberate:
- no "N open sessions" footer;
- no "Tab “…”" clause in the header (Synopia knows no terminal tabs);
- "… N earlier items not shown" and "diff cut at 400 lines" without "in this prototype", so a cut diff is a little narrower.

## Focus rule: chrome-headless-shell only

- Symptom: a check run activates a browser, shows it in the Dock and takes keyboard focus from the desktop.
- Cause: Google Chrome.app run with `--headless` still registers as a macOS app.
- Workaround: `chrome-bin.sh` picks `$CHROME`, else the newest Playwright `chrome-headless-shell` under `~/Library/Caches/ms-playwright/chromium_headless_shell-*/`, a plain binary with no app bundle. Install it with `npx playwright install chromium-headless-shell`. With neither, `chrome-bin.sh` exits 1 with that hint and `chrome.sh` and `compare.sh` stop; there is no fallback to a browser app (NFR-04). `chrome.sh` passes no `--headless` flag: the shell is headless already.
- Never launch Google Chrome.app, Chrome for Testing.app or `build/Synopia.app` from a check, and use no osascript, UI scripting or screencapture.
- Code: `app/web/dev/chrome-bin.sh`, `cdp/chrome.sh`. Commit c4374af.

## Browser quirks the harness handles

### Quirk: first key after a load is dropped

- Symptom: the first key a check sends after navigation has no effect.
- Cause: headless Chrome can drop the first key event after a load. Cause unknown beyond that.
- Workaround: before the first key on each document, `c.key()` sends no-op Shift keys (up to 20, with `Page.bringToFront`) until a capture-phase `keydown` listener fires. Checks need no workaround of their own.
- Code: `cdp.mjs` `raw`, `prime` and `key` (67-87).

### Quirk: hidden or unfocused pages get no frames

- Symptom: animations and `requestAnimationFrame` stall; each CDP mouse event waits about 5 s.
- Cause: a page that reports hidden or unfocused (display asleep, a settings tab the browser opens itself) gets no animation frames.
- Workaround: `Emulation.setFocusEmulationEnabled {enabled: true}` and `Page.bringToFront` at connect and before each load; the ready signal requires `visibilityState === 'visible'` and `document.hasFocus()`. `chrome.sh` also passes `--disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding`.
- Code: `cdp.mjs` 42-45 and `load`; `chrome.sh`.

### Injected scripts are outside the page's CSP

A script added with `Page.addScriptToEvaluateOnNewDocument` is not subject to the page's CSP and runs before the page's own scripts. The harness wraps `WebSocket` there to count socket messages by type (`__synSeen`): a listener added in the constructor runs before the `onmessage` the page sets later. `csp.mjs` relies on the same fact to plant a handler and check the page blocks its own inline copy. Code: `cdp.mjs` `SEEN` (7-10); `csp.mjs` 15.

### Web-font swap

- Symptom: a block moves about 52 px between a measurement and a click.
- Cause: a font face loads only when text first needs it, and text set before it arrives rewraps when it does. The bundled faces (`app/web/fonts`, `app.css` `@font-face`, `font-display: block`) are local, so this is rare, but a weight first used by a later render still loads then.
- Workaround: checks that measure position wait for `document.fonts.ready`. `csp.mjs` checks that both families load from the bundle and nothing comes from another host.
- Code: `earlier.mjs` 57-59. Commit 844aba1.

### One browser at a time for animation suites

Two `run.sh all` at once pass, but `tween` and `motion` sample animation frames, so they are steadier with one browser running. Source: runs on the baseline machine, 2026-11-24.

`run.sh all` runs 4 suites at a time: about 80 s for 31 suites, against about 270 s one after the other; 3 runs passed. At 6 at a time it takes about 64 s, but `steps` "Shell in Claude's turn" (a timing check) failed once in 2 runs, so 4 is the default. A check that fails with the load is a wall-clock assertion to remove (above, "No wall-clock assertions in `--page`"), not a reason for fewer at a time. Source: runs on the baseline machine (8 cores), 2026-11-26.

### A shell view is a terminal

- Since 2026-11-27 a shell view's output is drawn by xterm.js (term.js), not as text in the DOM: read it with `__synopia.term().lines`, not `.bg-run .out`. Its DOM renderer puts each row in a `.xterm-rows` span with its colour as a computed style, which is how `bang` checks the palette.
- A key to the program: focus it with `i` (`term().focused`), then `c.key()` or `Input.insertText`; it goes out as `termInput`, which `spy()`/`sent('termInput')` show. Ctrl-C is `c.key('c', { code: 'KeyC', vk: 67, ctrl: true })`. Enter goes as `"\r"`.
- A resize: `Emulation.setDeviceMetricsOverride` shrinks the page; the terminal refits and the pty gets SIGWINCH (`bang` reads `stty size` from a WINCH trap). Clear the override after.
- `bang` covers the terminal: a `read` prompt gets typed keys and Backspace, Esc to normal mode then Esc to the program as ESC (a raw one-byte read), Ctrl-C interrupts, resizing changes `stty size`, red drawn in the light and dark palettes (the theme switch). `creds` types into the refresh's terminal; `rail` reads Claude's shells and monitors there, and g/G on its scrollback.

### Memory over a long run

The `memory` suite (2026-11-30, FR-RES-10) drives a day in about a minute: 6 sessions of 1,200 items (Bash results, tables, code, a 2560 x 1640 screenshot every 40 items, 60 background shells of 1,500 output lines each, a 300-item subagent), 10 cycles over all 6. A visit opens the session from the sidebar (two earlier pages the first time), its subagent and back, another shell's terminal from Past each cycle and back, a 4,000-line "Show all" result (injected `toolOutput`), ⌘F, and leaves it mid-way; the next visit must land on the same block within 1 px with one range ever shown.

- Measure after a forced GC: `HeapProfiler.collectGarbage` three times, then `Runtime.getHeapUsage` `usedSize` and `Memory.getDOMCounters`. `performance.memory` is coarse (bucketed) and includes garbage.
- The JS heap is not the process. The renderer's resident memory is read with `ps -o rss` of the browser's `--type=renderer` children (the browser is the one listening on `SYNOPIA_CHROME_PORT`). `SYNOPIA_MEMORY_DUMP=1` prints Chrome's memory-infra dump by allocator (`Tracing.requestMemoryDump` with `disabled-by-default-memory-infra`), which is what showed the decoded images: `cc/image_memory`. `SYNOPIA_MEMORY_LOG=1` prints each cycle.
- `blink_gc` keeps the pages its sweeps freed (its `allocated_objects` was 24 MB of 170 MB), so the renderer's RSS wanders by 100 MB between cycles with the DOM the same size: the check bounds the JS heap, the nodes and the listeners, not RSS.

Measured on 2026-11-30 (chrome-headless-shell, this Mac), JS heap after GC, cycle 2 then cycle 10, and the renderer's RSS at cycle 10:

| | heap, cycle 2 | heap, cycle 10 | renderer RSS, cycle 10 | listeners |
|---|---|---|---|---|
| before: every session's items, each shell's output and stream, whole results kept; the last terminal left mounted; full-size thumbnails | 20.0 MB | 63.8 MB (+5.5 MB a cycle) | 683 MB, 322 MB of it decoded images | 117 |
| after (FR-RES-10) | 8.2 MB | 8.5 MB | 508 MB, no decoded image over 2 MB | 82 |

The check: under 16 MB at every cycle, cycle 10 within 10 % of cycle 2, nodes within 5 %, listeners not more, Past drawing 50 of 61 lines, and no session but the one in view holding items.

## Writing a check

- `connect()` from `cdp.mjs` needs `SYNOPIA_CHROME_PORT`, which `run.sh` sets. Each check times out after 180 s.
- `await c.load(url, extra)` navigates and waits for ready: the first `hello`, the sidebar rendered, the message box, the current view's first `items`, no UI restore in flight, the window visible and focused, plus `extra`. The page's half is `__synopia.ready()`; on a timeout the failure prints `__synopia.readiness()`. Do not navigate and sleep.
- A check reads the page through the test API below and the DOM only, never through page globals.
- `c.ev(expr)` returns the expression's value and throws on a page exception (a `PageError` naming the expression). A throw anywhere ends the check with `FAIL the check threw: …` after the checks counted so far, and exit 1.
- `c.check(name, ok)` passes only when `ok === true`. A truthy string, number or object fails, with what it got. Compare explicitly or use `!!`.
- `c.print()` prints `N/M pass` and the failures and sets exit code 1 on a failure. A check that recorded nothing prints `FAIL no checks ran`. Never `process.exit(0)` after it.
- Wait with `c.until(expr, ms)` (default 5000; `until` in `helpers.mjs`), never a fixed sleep, and never assert a duration (above, "No wall-clock assertions in `--page`"). It polls until the value is `=== true`; a throw counts as not yet, and a throw on the last try is rethrown. A suite has no `until` of its own.
- `helpers.mjs` holds the shared pieces: `until`, `sleep`, `PageError`, `keyTable(c.key)` (letters, Shift letters, `esc`, `enter`, `tab`, `space`, `backspace`, `slash`, arrows, `next`/`prev` for Cmd-Shift-]/[, `cmdF`), `shot(c, file, clip)`, the test API wrappers `page(c)`, `spySent(c)` and `inject(c, msg)`, `serverSend(url, ...msgs)` (frames to the backend from a socket of its own, for state the page must find at load, such as a group made with `newGroup` and `moveSession`), and the record builders `line`, `fresh` and `records(cwd, ts)` with `rec`, `you`, `said` and `tool`. It imports nothing from `cdp.mjs`, so `make` modes use it without a browser.
- When two page actions must both happen before a server reply, do them in one `ev`.
- `crc32` from `node:zlib` (Node 22.2+) builds the PNG fixtures in `images.mjs` 11.
- A new suite goes in `SUITES` and the header list in `run.sh`; a fixture it writes goes through the `make` branch there.

## Test API: `window.__synopia`

`app/web/js/test-api.js` defines it, an ES module that `main.js` installs before it connects. Page modules may change freely behind it. A getter returns a copy (`structuredClone`), so a check cannot change the page through it. Write `__synopia.cur()` inside a page expression; `page(c).cur()` from the suite.

| Member | Returns |
|---|---|
| `ready()` | `true` once the first `hello` is applied, the sidebar has a row, the message box exists, the current view is mounted and no UI restore is in flight |
| `readiness()` | the parts of `ready()`: `{connected, uiLoaded, restoring, rows, box, current, mounted}` |
| `current()` | the shown session's id, or null |
| `view()` | the subagent id shown, null for the main conversation |
| `mode()` | `"normal"` or `"insert"` |
| `mounted()` | `"<sid>\|<agent>"` of the view on screen, or null |
| `restoring()` | `true` while a restored view still waits for its items |
| `cur()` | the shown session: `{id, title, state, items, total, agents, background, outbox, …}`; `state` is the backend's (`status.ts` `sessionState`: `status`, `since`, `detail`, `light`, `tone`, `word`, `mark`, `stopped`, `needsYou`, `review`, `driven`) |
| `data()` | every session, in the server's order (only the viewed one holds items) |
| `pending(sid)` | that session's requests (question, permission, plan), oldest first |
| `layout()` | the sidebar's groups as the backend sent them, closed sessions' ids included |
| `acting()` | actions sent and not acked yet; 0 once every intent's result (its `layout` frame comes first) is in |
| `spy()` | starts recording, dropping what an earlier `spy()` recorded |
| `sent(...types)` | frames the page sent since `spy()`, of those types (all with none) |
| `received(...types)` | frames from the server since `spy()`, before the page applied them |
| `inject(msg)` | hands `msg` to the page's message handler, as if the server sent it, past the schema check and the version check of `connection.js` |
| `anchor()` | the log's scroll anchor: `{id, off}` (an item block's key and the pixels into it); at the end `{bottom: true, id, off}` with the last block on screen; `{bottom: true}` alone with no block |
| `from(sid, agent)` | the oldest item id that view had loaded (sent with `view`), or null |
| `attachments()` | the message box's pasted images: `{id, n, mediaType, url, data}`, `data` null until read |
| `prompt()` | the prompt above the box: `"interrupt"` (Esc), `"background"` (b), `"close"` (x) or null |
| `card(sid)` | the cursor and picks of that session's card (`{qi, oi, picks, own, notes, target, …}`; the shown session without `sid`), or null |
| `cards()` | every card's state, keyed `"<sid>:<request id>"` |
| `preview()` | the file preview: `{shown, path}` |
| `find()` | the transcript's find bar (find.js): `{shown, q, at, total, count, hits, waiting}`, `count` the text it shows ("3 of 12", "No matches") |
| `term()` | a shell view's terminal (term.js, 2026-11-27): `{id, writable, cols, rows, focused, lines, top, atTop, atEnd}`, `lines` its scrollback and screen as text (wrapped rows joined, trailing spaces and empty lines off), `top` the first line on screen; null with no terminal |
| `openList()` | the Open list: `{shown, filter}` |
| `mcp()` | the MCP panel: `{shown, sid, servers, error, note, sel, action}` |
| `rules()` | the rules card (`rules.js`): `{open, sid, list, row, key, oi, sel, edit, n, done, sending, frame}`, `frame` the shown session's folder's `harness` frame or null |
| `marks()` | every mark kind in the marks table |
| `mark(kind, size)` | a mark's markup, `size` in px |
| `render(...parts)` | re-renders `"side"`, `"conv"`, `"header"`, `"log"`, `"card"` or `"rail"`, as a server message does |
| `redraw()` | re-renders the transcript with every block replaced |
| `resetTweens()` | the sidebar forgets its sub-line tweens, so the next render is a fresh one |

- Nothing is recorded until `spy()`; in use the API costs a null check per frame. While spying, `connection.js` hands each frame to `tap.sent` in `send` and to `tap.got` before the schema check, so `received("ack")` holds the acks. An action is recorded with its `id` (`connection.js` `act`); one refused while the socket is down is not sent, so not recorded.
- No suite reads a page global. State goes in by `inject` (a server message) or `serverSend` (stored before a load), actions by the DOM: a click, a key, a `pagehide` event (`ui-state.js` flushes the UI state on it).
- Switch views the way a user does: click `#conv [data-agent="<id>"]` for a subagent, `#conv [data-back]` for the main conversation, a `#groups .row` for a session.
- Open things as a user does: `#open` for the Open list, `#theme` for the theme (Alt-click follows the system), a clicked `a[data-path]` for the file preview and a clicked `.thumb[data-full-src]` for the image viewer. Both are document-level click handlers (`transcript.js`, `images.js`), so a link or thumbnail the check adds works too.
- The protocol has no message that drops a background entry or a subagent. `tween` and `motion` inject a `session` message with the shorter list: `inject` skips the schema check, and `applySession` copies every field it gets (`state.js`).

## Page unit tests

`app/web/test/*.test.js` run the page modules' pure parts in Node: `format.test.js` (escaping, durations, clocks, the model label), `md.test.js` (markdown, answer text), `escape.test.js` (every HTML builder with hostile text), `preview.test.js` (find offsets), `transcript.test.js` (block signatures, how a turn ends), `connection.test.js` (a daemon of another protocol version, with stand-ins for the socket and the page globals), `contrast.test.js` (dark mode text keeps 4.5:1). `app/check.sh` runs them in its `web` line.
- `format.js` and `md.js` touch no browser global and import directly. A module that adds listeners or reads `#conv` when it loads needs `import "./stub-dom.js"` first: inert stand-ins of `document`, `window`, `location` (`?token=t`) and the rest. Static imports run in order, so the stub comes before the modules.
- `stub-dom.js` also stands in for `matchMedia` and `localStorage` (`theme-switch.js` reads both on load). `build-proto-fixture.ts` imports `card.js` the same way, with dynamic imports after the backend's modules have loaded, so those see no `window`.
- `dev/check-web.mjs` (the `web` line) also fails on an import cycle between page modules and on a module other than `test-api.js` that writes `window`. A module that would need one the other way gets a hook that `main.js` wires (`ui-state.js` `useLog`, `useBox`, `useCards`; `sidebar.js` `onPick`; `theme-switch.js` `onThemeChange`; `tween.js` `onGraceEnd`).

## Backend tests

- `node --test test/` fails on a directory in Node 22.13; pass a glob: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/*.test.ts`. Code: `check.sh` 16-17, `backend/package.json` 8.
- `daemon.test.ts` spawns the real `main.ts` with `--experimental-strip-types`. The restart test leaves a detached successor that the test must kill.
- Every daemon a test starts runs on a state folder passed through `own()` (`daemon-harness.ts`; `startDaemon` does it): when the test file ends, is signalled or exits, whatever still names one is SIGKILLed. A daemon left by a check that failed before its own stop kept the test file's process, and so `check.sh`, waiting forever (2026-12-02: `isLive` was false when `ps` took over its 2 s on a loaded machine, and the stale-`daemon.json` test never reached its SIGTERM).
- No wall-clock assertion here either (2026-12-03: ten runs of the suite beside other sessions' runs, at a load average of 10 to 28, failed 1 to 27 tests each with no bug). Code that times itself (an idle end, a debounce, a spacing) runs on a fake clock: `fakeClock(t)` and `advance(t, ms)` in `test/support/fake-query.ts` (node:test's mock timers for `setTimeout` and `Date`, enabled before the code under test is built). A fake process's exit waits on a gate the test opens (`FakeCall.exit`, with `inputClosed` to wait on), not on a delay. A cost is CPU time (`process.cpuUsage`), not elapsed time: the 50 MB first read in `tail.test.ts`.
- A wait on a process start (a daemon's `daemon.json`, a new daemon after a handover) is guarded by `START_MS` (`daemon-harness.ts`, 120 s): a start passed 20 s at a load average of 28. Tests that hand over pass `--successor-ms` with it, so the old daemon doesn't give up on a slow new one; and they await the new `daemon.json` before the old daemon's exit, which never comes when the handover failed (that order turned a failure into a hang of the whole suite).
- A test waits on what it needs, not a sleep: a file read the code starts and doesn't await, a shell's fork (`resources.test.ts` tells the shell when to fork through its stdin). A probe that answers `null` (`ps` or `taskpolicy` past its 2 s: unknown) is asked again, as the code does on its next walk.
- The contract tests run a real daemon through `test/daemon-harness.ts` (`startDaemon`, `shellDaemon`, `connectPage`, `api`, `fixtureCopy`, `backendCopy`, `watchDaemonJson`): `protocol-golden.test.ts` (the server's frames on the fixture tree against `test/golden/*.json`; `SYNOPIA_GOLDEN=update` rewrites them, then read the diff), `router.test.ts` (page frames and what they change), `shell-contract.test.ts` (what `DaemonFiles.swift`, `Backend.swift` and `AppDelegate.swift` decode, a handover's `daemon.json` too) and `handover.test.ts`.
- `handover.test.ts` runs on a copy of `app/backend` (`backendCopy`) whose `main.ts` each case replaces, and takes under 5 s: the test-only flags `--update-read-ms` and `--successor-ms` cut the 10 s code reading and the 20 s successor wait. Its three cases run concurrently.
- The handover test makes work start on cue with `send` frames: it shortens its copy of the script so a message that starts a turn is worked on for 400 ms (`sdk-script.json` `onSend`, 3 s in the fixture).

## Date-relative fixtures

Status depends on age: `STALE_MS` 15 min, `QUIET_MS` 30 min, `ASK_STALE_MS` 12 h (`status.ts` constants). A fixture record with a fixed date flips status once it ages past a threshold.
- Date such records at run time, or touch the fixture file's mtime.
- `status.test.ts` sets a tracked fixture file's mtime to now (`fs.utimesSync` in the "badge: …" case) and dates an appended answer at run time. Commit 3c6f8c2.

## Real data

Fixtures, storyboards and captured menus hold invented data only. Never copy from `~/.claude/projects` or `~/.claude/sessions`, never read `~/.claude/sessions/*.key`, and never commit `prototype/transcripts.js` or `spike/logs/`.
