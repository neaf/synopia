# macOS

Facts about macOS itself that Synopia's daemon, shell and tools depend on. AppKit and WKWebView are in [WKWebView and AppKit](WKWebView%20and%20AppKit.md); `ps` start strings for the daemon are in [Daemon files](Daemon%20files.md#quirk-process-start-strings). Sources: code, tests, and live runs recorded in `.ai-notes/app/README.md` at tag `rearch-base`.

## PATH for apps and daemons

### Quirk: Finder-launched apps lack the shell's PATH

- Symptom: the app can't find `node` (asdf); a daemon started from the Dock can't find `gh`, `brew`, asdf shims or `bat`.
- Cause: GUI launches get launchd's short PATH, not the login shell's.
- Workaround, shell: `app/build.sh` bakes the absolute node path into the bundle's `config.json`. Rebuild after a Node upgrade. Code: `build.sh` (`node=`, `config.json`); `Backend.swift` `BackendConfig`.
- Workaround, daemon: at start (not under `--sdk-script`, not in a successor) `login-env.ts` runs `$SHELL -l -i -c 'printf <marker>\0; /usr/bin/env -0'` with a 5 s limit (process group killed on timeout) and merges an allow-list into `process.env`: `PATH`, `MANPATH`, `ASDF_DIR`, `ASDF_DATA_DIR`, `HOMEBREW_PREFIX`, `HOMEBREW_CELLAR`, `HOMEBREW_REPOSITORY`, `LANG`, `LC_*`, `SSH_AUTH_SOCK`, `GOPATH`, `JAVA_HOME`, `PYENV_ROOT`, `NVM_DIR`. Login PATH first, then current folders it lacks. When the shell fails: `/opt/homebrew/bin`, `/usr/local/bin`, the asdf shims and node's own folder are prepended. It sets `SYNOPIA_LOGIN_ENV=1` so a successor doesn't ask again. Logged as `env.login how=login|fallback vars=N`, never values. Code: `login-env.ts`; `main.ts` (the `loadLoginEnv` call). Live: a daemon started with `env -i` and launchd's PATH captured it in about 0.2 s.
- Workaround, preview: `findBat` searches PATH, then `/opt/homebrew/bin` and `/usr/local/bin`. Code: `preview.ts` `findBat` (196-207).

### Quirk: login shell noise

- Symptom: the first variables parsed are garbage.
- Cause: an interactive login shell (`-l -i`) can print anything before the command runs (motd, prompts, rc output).
- Workaround: print a marker plus NUL first and parse `env -0` output only after it.
- Code: `login-env.ts` `MARK`, `parseEnv0` (23-38). Test: `login-env.test.ts`.

## Environment for a GUI app

A test can pass variables to an app it launches only through `open --env NAME=value <app>` (`SYNOPIA_STATE_DIR`, `SYNOPIA_SNAPSHOT`). Source: DEVELOPMENT.md "A test app on its own state". Page checks never launch the app; see [Page checks](Page%20checks.md).

## `ps`

Every `ps` call for one process is `/bin/ps -o <field>= -p <pid>` with env `LC_ALL=C TZ=UTC`, run async with a 2 s timeout, so it never blocks the event loop. The two listings of all the user's processes are under "Processes by an environment variable". Code: `macos.ts` `ps`. Test: `macos.test.ts`.

| Outcome | `ps` does | `macos.ts` gives |
|---|---|---|
| the process exists | exit 0, the field on stdout | the text, trimmed |
| no such process | exit 1, nothing on stdout | `''` (`parentOf`: 0) |
| timeout, spawn error, any other exit | killed, or no output | `null`: unknown, ask again later |

- `ps -o tty=` gives `ttysNNN`, `??` when the process has no terminal. Code: `macos.ts` `ttyOf`; `cli-terminals.ts` `ttyDevice`. Test: `cli-terminals.test.ts` "takeoverNote and ttyDevice".
- `ps -o lstart=` depends on locale and zone and pads single-digit days (`Wed Nov  4 …`); run it with `LC_ALL=C TZ=UTC`. `procStart` keeps the text as printed; `sameStart` compares two with runs of spaces squashed. See [Daemon files](Daemon%20files.md#quirk-process-start-strings). Test: `macos.test.ts` "a single-digit day padded".
- Liveness is `kill(pid, 0)`: alive when it succeeds or fails with `EPERM` (another user's process). Code: `macos.ts` `alive`.
- A child spawned `detached` leads its own process group; `signalGroup` signals the whole group (`kill(-pid)`), so grandchildren end too. Code: `macos.ts` `signalGroup`; user `login-env.ts`. A child that leads a session or group of its own escapes it, so the trees Synopia owns end by a walk instead ("Process trees").

## Process trees

`reap.ts` (2026-11-30, FR-PRC-01..04) ends every tree Synopia starts: a session's Claude Code with everything under it, and the command of a `!` run or the credential refresh. Why: on 2026-11-30 six sessions ran jest and typechecks at once and the 16 GB machine ran out of memory; the user paused two Claude Code processes with SIGSTOP, then Stop All left them running under launchd, and jest workers outlived their parents. Code: `reap.ts`, `macos.ts` `procRows`, `parseRows`. Test: `reap.test.ts`.

| Call | Prints |
|---|---|
| `ps -x -U <uid> -o pid=,ppid=,stat=,lstart=` (env `LC_ALL=C TZ=UTC`, 2 s timeout) | per process of this user: pid, parent pid, state (`Ss`, `S+`, `R`, `T`, `Z`…), start (`Mon Nov 30 13:36:21 2026`, a single-digit day padded), then trailing spaces. About 340 lines, well under 0.1 s |

- The state's first letter: `T` stopped (SIGSTOP, Ctrl-Z, SIGTTIN), `Z` a zombie (ended, not yet waited for: counts as gone). An `s` after it marks a session leader.
- The tree is walked by parent pid, never by process group: the CLI starts each Bash tool command as a session leader with its own group ([Claude Code terminals](Claude%20Code%20terminals.md#process-groups-of-a-sessions-process)), and a `nohup … &` job stays in its tool call's group, so a group signal would miss the first and hit the second.
- The tree is taken while its root lives. Once a parent ends, macOS gives its children launchd (pid 1) as parent ("A detached job's parent" below), and they can no longer be told from a detached job; taken before, they are still known by pid and start.
- Before any signal the listing is read again, and only members with the same pid and start are signalled: a pid that ended meanwhile may belong to another process.
- Order: SIGCONT to every member in state `T`, then SIGTERM deepest first (jest's workers before jest, jest before yarn, yarn before the shell, the root last), so no parent sees a child die and starts another. Every 100 ms the listing is read again; after 3 s SIGKILL goes to each member still there with its start, and to what it started since.
- Stopped processes, checked 2026-11-30 (Node 22, a scripted check now pinned by the test below): SIGTERM to a stopped process whose SIGTERM action is the default ends it at once, no SIGCONT needed (`/bin/sleep`). A process that handles SIGTERM (a `process.on('SIGTERM')` handler, a shell's `trap`; Claude Code has one) stays stopped with the signal pending, and its handler runs only once it gets SIGCONT. That is why the two paused Claude Code processes outlived Stop All. Test: `reap.test.ts` "macOS: ps shows a stopped process as T; SIGTERM ends it at once without a handler, and only once continued with one".
- The daemon waits for every end in flight before it exits (`Reaper.settled`, at most the 3 s grace and a listing). The crash exit can't wait: one blocking listing (`procRowsSync`), then SIGCONT and SIGTERM to each tree it owns (`endAllSync`); what is left the next backend ends at its start (`orphans.ts`).
- A previous backend's Claude Code, found at start: a process of this user whose parent is launchd, whose command is the bundled CLI, and whose environment carries `SYNOPIA_SESSION` with a session of this state folder's open list (`procsWithEnv`, "Processes by an environment variable"). A live backend's Claude Code is that backend's child, never launchd's. Logged as `orphans.ended cli=N n=N continued=N killed=N`. Code: `orphans.ts`. Test: `reap.test.ts` "orphans: …".
- Exempt: a detached job (`detached.ts`) left the tree before it was taken (its Bash call's shell ended, launchd adopted it), so it is never in one.
- Known gap: when a session's Claude Code ends by itself without Synopia asking (a crash of the CLI), its tree wasn't taken; a tool call's shell it leaves running is adopted by launchd and shows as a detached run in the session's panel, where x, x stops it: the call has no result, so it counts as over at the process's end (`Transcript.bashCalls`, 2026-12-01) and shows 30 s later.
- `resources.ts` (2026-11-30) reads the same listing every 5 s for each session's memory and priority (below): one tree reader.

## Memory of a process

`resources.ts` (2026-11-30, FR-RES-06) sums each session's memory from its tree. Settled with scripted checks on this machine, 2026-11-30, on processes the check started (`sleep`, a `node` holding a 40 MB buffer). Source: `man footprint`. Code: `macos.ts` `footprints`, `parseFootprint`. Test: `resources.test.ts` "footprint JSON …", "footprint on processes this test started …".

- The number is the physical footprint: what macOS counts against the machine, the dirty memory of the process including what is compressed or swapped (`man footprint`, "Dirty", "(Swapped)"). Activity Monitor's Memory column shows it. RSS (`ps -o rss`) leaves out compressed and swapped pages: on 2026-11-30 a Ruby language server showed 1 MB of RSS and 1996 MB of footprint, most of it compressed or in swap. So RSS is never used.
- Call: `/usr/bin/footprint -j <file> -f bytes --pid <pid> [--pid <pid> …]`, one call for every pid, about 0.05 s for three processes and 0.2 s for twelve. `top -l 1 -stats pid,mem` gives the same number for every process but costs 0.5 s, mostly system CPU: too heavy every 15 s.
- `-j <file>` writes JSON to that file; the text on stdout is for people and isn't read. It can't write to `/dev/stdout` ("Unable to open JSON writer: Permission denied", exit 73), so the file is `<state>/footprint.json`, overwritten each time.
- JSON shape: `{unit: "byte", "bytes per unit": 1, processes: [{name, pid, footprint, categories, auxiliary: {phys_footprint, phys_footprint_peak}, …}], errors, warnings, summary, "total footprint", …}`; `footprint` in units of `bytes per unit` (1 with `-f bytes`).
- `--pid`, never `-p`: `-p` takes a number that names no live pid as a partial process name (`-p 1` matched every process with a 1 in its name). With `--pid`, a pid that is gone or not this user's prints "Unable to analyze process with pid N" on stderr and is left out; the others are reported, exit 0. With none found it exits 66 and writes no file.
- Memory shared between processes counts once per process here, so a session's sum overstates a little.

## Background priority

`resources.ts` (2026-11-30, FR-RES-08) runs the processes of sessions not in view at background priority. Settled with scripted checks on this machine, 2026-11-30, on `sh` and `sleep` processes the check started. Source: `man taskpolicy`, `man setpriority`. Code: `macos.ts` `setBackground`. Test: `resources.test.ts` "taskpolicy -b/-B on processes this test started …".

- `/usr/sbin/taskpolicy -b -p <pid>` puts a running process in the background state (`setpriority(2)` with `PRIO_DARWIN_BG`: lowest CPU priority, throttled disk I/O, throttled network on sockets opened afterwards); `-B -p <pid>` takes it out. Both exit 0, again too; a gone pid exits 70 ("setpriority(): No such process"), one not ours exits 70 ("Operation not permitted"). Seen in `ps -o pri=`: 31 drops to 4 and comes back.
- Per pid: the call changes that process only; its children keep their state. A child forked after its parent went to the background inherits it, and `-B` on the parent leaves such a child in the background: each pid needs its own call. So each walk sets every process of a tree that is new or in the wrong state, and skips one that is new since the last walk under a parent set to the same state before it.
- A process in the background may take its own child out with `-B -p` (exit 0, 4 back to 31), so a check whose runner is in the background (a Synopia session not in view, 2026-12-03) starts its child with `-B` first. Not when the runner was started by `taskpolicy -b <program>`: `-B -p` on its child exits 0 and leaves it at 4; the check then skips. (`taskpolicy -B <program>` doesn't exist: `-B` needs `-p`.) Settled 2026-12-03 with one scripted check on `sh` and `sleep`.
- Ruled out: `renice`/`nice` (only the super-user may raise a priority back), `setpriority(PRIO_DARWIN_PROCESS, 0, PRIO_DARWIN_BG)` (the caller only), `taskpolicy -c <clamp> <program>` (fixed for the life of the process), `taskpolicy -m` (what happens at the limit isn't documented).
- It frees no memory.

## What the shell reports

The backend can't read the kernel's memory-pressure events or the thermal state itself; the shell reads both and sends them with each badge poll, every 2 s (`GET /api/badge?token=…&pressure=…&thermal=…&front=…`, 2026-11-30, FR-RES-02). Code: `HostState.swift`, `Backend.swift` `poll`, `resources.ts` `hostOf`. Test: `resources.test.ts` "hostOf …".

- `pressure`: `DispatchSource.makeMemoryPressureSource(eventMask: [.normal, .warning, .critical])` (Apple Dispatch docs) calls on each change of the kernel's level; it has no reading of the current level, so it starts at `normal`. The kernel's level came late on 2026-11-30: it read normal with 5.6 GB of 7 GB swap in use, which is why the sessions' share counts too. The undocumented `kern.memorystatus_vm_pressure_level` sysctl isn't used.
- `thermal`: `ProcessInfo.processInfo.thermalState` (Foundation docs): `nominal`, `fair`, `serious`, `critical`.
- `front`: `NSApp.isActive`.
- A backend run in a browser (`dev.sh`) has no shell: normal, nominal, front.

## Processes by an environment variable

`detached.ts` (2026-11-30) finds the jobs a session left running by the mark `SYNOPIA_SESSION=<session id>` in their environment. Every listing runs async with env `LC_ALL=C TZ=UTC`, a 2 s timeout and a 64 MB output cap. Code: `macos.ts` `procsWithEnv`, `stdoutOf`. Test: `detached.test.ts`. Settled with one scripted check on this machine, 2026-11-30 (`nohup` jobs started with the variable set, then the commands below).

| Call | Prints |
|---|---|
| `ps -wwxE -U <uid> -o pid=,command=` | per process: the pid, a space, its arguments joined by spaces, then its environment as `NAME=value` words. About 0.5 MB for 300 processes, 0.25 s |
| `ps -wwx -U <uid> -o pid=,ppid=,pgid=,lstart=,command=` | per process: pid, parent pid, process group (2026-12-01), start (`Mon Nov 30 12:35:29 2026`, a single-digit day padded, whole seconds), its arguments alone |
| `lsof -p <pid> -a -d 1 -Ftn` | field lines `p<pid>`, `f1`, `t<type>`, `n<name>`; exit 1 with nothing when there is no such process |

- `procsWithEnv` takes the environment as what follows the arguments of the second listing in the first, so a variable named in the arguments (`env NAME=… cmd`) doesn't count. A process in only one listing has no environment.
- `-ww`: no width limit. `-x`: processes with no terminal too. `-U`: the real user id, so only this user's processes. A byte `ps` can't print shows as `\` and three octal digits (vis(3); a newline in `sh -c` arguments is `\012`); `unvis` turns it back.
- The environment is the one at the process's exec, not what it set later.

### Quirk: a shell's environment is hidden

- Symptom: a `nohup sh -c '…' &` job never shows the mark, though its children do.
- Cause: `ps -E` prints no environment for `/bin/sh`, `bash`, `zsh` and `dash` processes, even of the same user; `sleep` and `node` under them show theirs. Checked 2026-11-30 outside the Bash tool's sandbox; inside it `ps -E` shows no environment for any process.
- Workaround: `detached.ts` climbs from each marked process to the job's top through marked processes and ones with no environment shown, stopping at launchd's child; through this daemon, or a process that shows an environment without the mark (the app, a terminal), it is no job. A job ends when its pid's start is gone, not when its marked children are, so a shell loop between two commands keeps running. A job that runs only shell builtins, with no marked process in it, isn't found.
- Code: `detached.ts` `rootOf`. Test: `detached.test.ts` "only top-level detached jobs".

### Tests never carry a session's mark

- Symptom (2026-12-03): process trees from `reap.test.ts`, stopped (state T), adopted by launchd and alive 20 hours later, showed as two detached runs of a real session: the check had run inside an agent of that session and inherited its `SYNOPIA_SESSION`.
- Fix: `app/check.sh`, `cdp/run.sh` and `npm test` drop `SYNOPIA_SESSION`, and `test/support/procs.ts` deletes it on import. Every test that starts a process tree owns it there (`own`, by pid and start) and ends it in a `finally` and its file's `after`: SIGCONT, then SIGKILL, to the owned processes and what runs under them. `check.sh` tags the run (`SYNOPIA_TEST_RUN=<its pid>`) and lists owned processes in a ledger (`SYNOPIA_TEST_LEDGER`); the guard `test/end/leaks.test.ts` runs after the suite, finds any still alive by either, ends them and fails. Inside the Bash tool's sandbox `ps -E` shows no environment, so there only the ledger counts.

### lsof types for descriptor 1

| `t` | `n` | `stdoutOf` gives |
|---|---|---|
| `REG` | the file's real path (`/private/tmp/…`) | `file` with the path |
| `CHR` | `/dev/null` | `null` |
| `CHR` | `/dev/ttys004` | `tty` |
| `PIPE` (or `FIFO`) | `->0x…` | `pipe` |
| anything else (`unix`, …) | | `other` |
| no `f1` line | | `none` |

### A detached job's parent

A job started with `&` from a Bash call has the call's shell as parent while the call runs; when the shell exits, macOS gives it launchd (pid 1) as parent. Claude Code's own process is the daemon's child, and its tool calls' shells, background shells and monitors are the CLI's. Checked 2026-11-30 (`sh -c` with `nohup … &`, parent read with `ps -o ppid=`).

Its process group stays the shell's (2026-12-01): the CLI starts each Bash call's shell as the leader of a group of its own ([Claude Code terminals](Claude%20Code%20terminals.md), PG-1), a non-interactive shell has no job control, so `&` jobs and double forks (`( cmd & )`) stay in that group, and after the shell exits they keep its pid as their pgid with no leader. Only a process that calls `setsid` (`setsid`, a browser a driver starts detached) leaves it. Checked 2026-12-01 on this machine: `/bin/zsh -c 'nohup sleep 3 >/dev/null 2>&1 & ( /bin/sleep 3 & ); echo $$'` spawned as its own group leader from node; 300 ms after the shell exited both sleeps read ppid 1 and pgid the shell's pid (`ps -x -o pid=,ppid=,pgid=,comm=`). A pgid isn't given to a new process while its group has members (POSIX), so a group's leader in a listing is the shell that started it.

`detached.ts` uses this as the Bash call's shell lineage (R7.1, FR-BG-09): a top whose group leader still runs under the daemon is inside a running call, tops of one group are one call's, and the leader's start seen while it ran dates the call. A `setsid` top has only its own start; `ps` gives whole seconds, so it is matched to a call's window with a second's slack either side. Code: `detached.ts` `scanOnce`, `windowCall`. Test: `detached.test.ts` "one run per Bash call", "nothing under a Bash call that still runs", `windowCall`.

## Real paths

- Symptom: a folder under `/tmp` shows as `/private/tmp/…`; a home folder reached through a link shows its target.
- Cause: on macOS `/tmp` is a link to `/private/tmp`, and the CLI and `listSessions()` give real paths.
- Workaround: `paths.ts` maps the real path of `/tmp` back to `/tmp` and the real path of home back to home, then home to `~`. Inside a text it maps only where a path starts (the start, or after a space, quote, bracket or shell operator), so `https://host/Users/x` and `/mnt/private/tmp` stay. Other links (a project folder reached through a symlink) show their real path.
- Code: `paths.ts` `rules`, `displayPath`, `displayIn`. Test: `paths.test.ts`.

## fs.watch merges and drops events

- Symptom: an appended line or a new subagent file is missed.
- Cause: on macOS `fs.watch` (FSEvents) can merge or drop events, and it arms asynchronously, so a change right after `watch()` can be lost.
- Workaround: every watcher has a poll beside it (tailer, subagent watcher, pid-file scan every 2 s).
- Code: `tail.ts` 1-3; `cli-terminals.ts` `watchDir`, `POLL_MS`. Test: `tail.test.ts` 110-112.

## Opening files: `/usr/bin/open`

- Files and URLs open through `execFile('/usr/bin/open', …)`, never a shell. Paths must be absolute and exist; URLs must be http or https.
- An allow-list of extensions (`OPEN_EXT`: documents, media, source code), on a regular file without an execute bit, checked by its own name and its real path's, opens with the default app. Everything else, folders and bundles too, is revealed with `open -R`.
- Why an allow-list: `.py` opens in the Python Launcher, which runs it; `.fileloc`, `.jar`, `.webloc`, `.mobileconfig` and `.prefPane` can run or install something. Shell and AppleScript files and names without an extension are left out too.
- Code: `open.ts` 1-20. Test: `open.test.ts` 42-62.

## Scaling images: `/usr/bin/sips`

- The log's thumbnails (2026-11-30, FR-RES-10): `sips -s format <png|jpeg> --resampleHeight 240 <in> --out <out>`, both files in a temp folder of its own, 10 s at most, through `execFile`. The flags are the man page's. The width follows the height, the shape kept (400 x 600 gives 160 x 240).
- sips reads by the bytes, not the name: a PNG named `in.jpg` scales, and `-s format jpeg` writes a JPEG. A file it can't read exits nonzero: the image then goes as it is. WebP comes out a PNG; a GIF is never given to it (it may move).
- Code: `thumbs.ts` `sipsShrink`. Test: `thumbs.test.ts` (the last test runs the real sips).

## bat

- Called as `bat --no-config --color=always --theme=<theme> --style=plain --paging=never --wrap=never [--line-range=:5000] --file-name=<base> -` with the text on stdin; languages from `bat --no-config --list-languages --color=never` once at start. Code: `preview.ts` `batArgs`, `loadBat` (227, 239-242). Test: `preview.test.ts` 124-135.
- `COLORTERM=truecolor` always, so the output is 24-bit whatever the daemon's environment. Code: `preview.ts` `batEnv` (185-187).

### Quirk: no GitHub Dark theme

- Symptom: the dark preview would not match the GitHub-like palette.
- Cause: bat ships `GitHub` but no GitHub Dark (`bat --list-themes`).
- Workaround: `Coldark-Dark` for the dark theme: GitHub Dark's blues and purples, and the only bundled theme whose every colour keeps about 4.3:1 contrast on the dark panel.
- Code: `preview.ts` `BAT_THEME` (92-94).

## File modes

`writeFileSync`'s `mode` is masked by the umask, so files that must be 0600 get an explicit `chmodSync`. See [Daemon files](Daemon%20files.md#state-folder).

## File locks

- `open(2)` on macOS takes `O_EXLOCK` (an exclusive `flock` taken atomically with the open) and `O_NONBLOCK` (fail with `EAGAIN` instead of waiting while another open file holds it). The lock belongs to the open file description and goes when the last descriptor closes, so a process that ends, by SIGKILL too, holds nothing. Source: `man 2 open`, `man 2 flock`.
- Node's `fs.constants` lists `O_NONBLOCK` (4) but not `O_EXLOCK`; Node passes a numeric flags value to `open(2)` as given (Node docs, File system flags), so `O_EXLOCK` is the header value `0x20` (`<sys/fcntl.h>`). Checked once on this machine: eight processes opening one file at the same moment, one got it, seven `EAGAIN`; it was free again after the holder's SIGKILL.
- Two opens in one process conflict too: the lock is per open, not per process.
- Code: `daemon-files.ts` `acquireLock`, `O_EXLOCK`. Test: `daemon-files.test.ts`.

## Jamf Protect

A locally `swiftc`-built app, with only the linker's ad-hoc signature, launched under Jamf Protect without being blocked (one author run, 2026-11-23; the spike is removed from the repo). `unverified` beyond that run: there is no codesign step in `build.sh`, and nothing is downloaded at build time that Jamf could block.

## Platform floor

`Info.plist` sets `LSMinimumSystemVersion` 26. The real minimum macOS is `unverified`; see [WKWebView and AppKit](WKWebView%20and%20AppKit.md#webkit-features-used). Node 22.13+ (`--experimental-strip-types`, no build step) and Swift from the command line tools.
