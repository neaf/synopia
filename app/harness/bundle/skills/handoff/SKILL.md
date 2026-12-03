---
name: handoff
description: Hands the current work off to a new session, invoked as `/handoff [notes]`. Writes the handoff file through the ai-notes skill and, where the host can start a session (Synopia), starts it; otherwise prints the prompt that starts it. `/handoff --share [notes]` hands it to another person on another machine instead, for state git does not carry (`.ai-notes/`, `.attack-plan/` kept in `.git/info/exclude`): a handoff written for them, its notes and run state zipped into `~/Downloads` after a secret scan, and the start prompt for the zip. Use when the user types `/handoff`, asks to hand the work off or to continue in a new session, or to hand it to a colleague.
---

# Handoff

Follow the "Handing off to a new session" section of [ai-notes](../ai-notes/SKILL.md). That section holds every step; this skill adds only the user's notes, and the share mode below.

The user's notes for the next session, to include word for word under their own heading (may be empty):

$ARGUMENTS

If the line above still reads as a placeholder (a dollar sign followed by ARGUMENTS), the host did not substitute it. The notes are then the words the user wrote after the skill name, or in the request that loaded this skill.

## Share mode

When the notes start with `--share`, the next session belongs to another person on another machine (the user, 2026-12-03: "We can't be persisting .ai-notes or .attack-plan. Maybe having a zip and a prompt that starts with the zip makes sense?"). Drop `--share` from the notes; the rest are the notes. `<skill>` is the folder that holds this file.

1. Write the handoff file as in ai-notes step 1, for that reader:
   - Paths relative to the repo root. No absolute path of this machine, no home folder, no worktree path.
   - Nothing that relies on this user's memory, settings or global rules: write each working rule that applies into the file as plain text, so it holds without agent-harness or Synopia, and leave out session ids and local tool state.
   - A "Setup" section: the tools the work runs (`gh`, a host such as Claude Code), agent-harness as an option only when the work uses its skills (`git clone https://github.com/neaf/agent-harness`, then run its `install.py`, or load the checkout as the `harness` plugin), and each access needed outside the repo by name (a Notion page or workspace, the ticket project, a dashboard, a review app), so the colleague can ask for it. Name things, never paste credentials.
   - The user's notes word for word, as usual.
2. Do ai-notes step 2. Skip step 3: no session starts here.
3. List the run-state folders the area or the handoff needs ([state.md](../harness-common/references/state.md)). The script finds `.attack-plan/<run>/` and `.rearch/` when a file of the area names them. Pass any other folder or file with `--include`.
4. Run, from the repo root:

   ```sh
   /usr/bin/python3 -I <skill>/scripts/share.py --area <area> --handoff .ai-notes/<area>/handoff-<slug>.md [--include <path>]... --prompt
   ```

   It writes `~/Downloads/<repo>-<area>-handoff-<date>.zip`: the files under their repo-relative paths, plus `HANDOFF-README.md` at the zip's root. That README is instructions for the receiving AI session, not only for a person: inspect the zip before extracting it (refuse absolute paths and `..`), find the colleague's local checkout of the repo (the current folder if its remote or name matches, else ask for the path), show what would be overwritten and ask before replacing, extract into the checkout's root, add the folders to that checkout's `.git/info/exclude`, then read the handoff file. It prints one summary line, then the start prompt.
5. When it prints `STOPPED`, it found things that look like secrets and wrote nothing. Show the user the list (file, line, kind; the script never prints the value) and ask whether to edit them out or share as they are. Never edit or strip anything without their answer. Edit what they name, or rerun with `--accept-findings` once they confirm the list.
6. End the reply with the zip's path, one line on what it holds, and "Send the zip, then the colleague starts with:" and the start prompt in a code block, word for word. The prompt is short: it names the zip under `~/Downloads/` and the repo, and says to follow the zip's `HANDOFF-README.md`. The colleague only drops the zip in `~/Downloads`; their AI decides where the files go. The README's exclude step is the first write of [state.md](../harness-common/references/state.md) "Private state" on the colleague's machine: state the project commits travels through git, not the zip.

| Exit | Line |
|---|---|
| 0 | `wrote <zip>: <n> files from <folders>, <size> KB[, <k> findings accepted]` (`replaced` when the zip existed), then the prompt with `--prompt` |
| 1 | `<file>:<line>: <kind>` per finding, then `STOPPED: <n> possible secrets in <m> files, nothing written. ...` |
| 2 | `share.py: <cause>` on stderr: not a repo, no such area, the handoff outside the area, a path outside the repo |

Tests: `PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -I -m unittest discover -s <skill>/tests`.
