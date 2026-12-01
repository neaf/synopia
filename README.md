# Synopia

A macOS app for running several Claude Code sessions side by side: one window that shows every open session, says which one needs you, and lets you chat in any of them.

## You need

- macOS 26, with the Xcode command line tools: `xcode-select --install`.
- Node 22.13 or later on your PATH.
- [Claude Code](https://docs.claude.com/en/docs/claude-code), installed and logged in. Synopia uses your Claude Code login and settings, so turns cost what they cost in the terminal, and your permission mode applies.
- Optional: [GitHub CLI](https://cli.github.com) (`gh`), logged in, for the PR skills. [bat](https://github.com/sharkdp/bat), for highlighted file previews.

## Install

```sh
git clone https://github.com/neaf/synopia.git
cd synopia
(cd app/backend && npm ci)
app/build.sh
open build/Synopia.app
```

The app opens on the folder list. Pick a folder to start your first session there.

## Update

```sh
git pull
app/build.sh
```

Then quit Synopia with ⌘Q and open `build/Synopia.app` again. Sessions keep running while the app is closed.

## Use

Synopia works like Vim: in normal mode keys act on the app, and in insert mode you type a message.

| Key | Does |
|---|---|
| `n` | New session: pick a folder |
| `o` | Open a past session |
| Ctrl+J, Ctrl+K | Next or previous session |
| `i` | Type a message; Enter sends it |
| Esc | Back to normal mode; Esc twice interrupts Claude |
| `x` `x` | Close the session (in a command's view: stop the command) |
| `/` | Commands and skills |
| `!` | Run a shell command (first character of the message) |
| ⌘Q | Quit the app; sessions keep running |
| ⌥⌘Q | Stop all work and quit |

The sidebar shows each session's state: Thinking, Running a command, Waiting (something is running and will come back to you), Your turn, or Needs you (Claude asks a question or a permission).

## The bundled skills

Synopia ships a set of skills and working rules ([agent-harness](https://github.com/neaf/agent-harness)) to every session it runs. Type `/harness:` to list them, for example `/harness:handoff` to continue in a new session, or `/harness:pr-overview` for a report of a project's pull requests. If your own `CLAUDE.md` disagrees with one of the bundled rules, a quiet "Rules differ" line appears at the end of the transcript: click it, or type `/rules`, to choose.

## More

To work on Synopia itself, see [DEVELOPMENT.md](DEVELOPMENT.md).

[MIT](LICENSE). The bundled fonts in `app/web/fonts/` keep their own SIL Open Font License files.
