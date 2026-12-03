# Run state

What every long-running harness skill keeps so a new session can resume. The layout stays per skill. This is the minimum each one holds.

| Skill | Resume file |
|---|---|
| rearchitect | `.rearch/STATE.md` (models table in `.rearch/baseline.md`) |
| attack-plan-create | `.attack-plan/<slug>/STATE.md` |
| attack-plan-milestone-execute, qa-session, any ai-notes area | `.ai-notes/<area>/README.md`, section "State (start here)" |
| storyboard | none (below) |

## Minimum

1. A `Next:` line, or a fenced `Next prompt` block, that a new session can act on alone.
2. A `Models for this run` table when the skill spawns subagents.
3. Facts and decisions the next session needs, each written once.

## Models for this run

A heading named `Models for this run`, one line with the tool and the date the user confirmed it, then the table:

```markdown
## Models for this run

Confirmed by the user on <date> in <tool>.

| Tier | Model |
|---|---|
| fast | `<value>` |
| default | `<value>` |
| strong | `<value>` |
```

- `<value>` is what the tool takes: on Claude Code an alias from the Agent tool's `model` parameter, on opencode a `provider/model` id from `opencode.py models`. A label may stand outside the backticks.
- More columns, such as the agents per tier, are allowed. `opencode.py apply-tiers` reads the Tier and Model columns.
- A resume in another tool runs the gate again ([model-tiers.md](model-tiers.md)).

## Private state

State is private by default: it stays out of the repository unless the project says to commit it (the user, 2026-12-03: "yes, private by default"). State folders are the top-level folders the skills write: `.ai-notes/`, `.attack-plan/`, `.rearch/`.

1. **The first write.** When a skill first creates a state folder in a repo, and neither 2 nor 3 applies, it runs `git check-ignore -q <folder>/` from the repo root. Exit 1 means nothing ignores it yet (`.gitignore`, `.git/info/exclude`, the global gitignore): add the line `<folder>/` to the file that `git rev-parse --git-path info/exclude` names. Never edit `.gitignore` or the global gitignore. The exclude file covers every worktree of the repo and is never shared (`../topics/git.md` "`.git/info/exclude` and worktrees").
2. **Opting in.** A project commits a state folder when its `AGENTS.md` or `CLAUDE.md` at the repo root holds the phrase ``Commit `<folder>/` `` for it, for example ``Commit `.ai-notes/` ``. Then the skill adds no exclude line and commits the folder with the work it records.
3. **Already committed.** When `git ls-files <folder>/` lists files, git tracks the folder: leave it as it is, add no exclude line and untrack nothing. Say so once in the reply, for example "`.ai-notes/` is committed in this repo, so the notes go into git."

Private state reaches a colleague on another machine through `/handoff --share` (the handoff skill), never through git.

## Single-spawn skills

A skill with one spawn per use and no resume file of its own (storyboard):

- When the work has an ai-notes area, the `Models for this run` table and the `Next:` line go in its "State (start here)" section.
- Otherwise the tier gate runs in the session, and the hand-over ends with a fenced resume prompt that names the output path.

## Stopping

Stop near 70% of the context window, and whenever the user asks. Write the resume file first, then print the `Next prompt`.
