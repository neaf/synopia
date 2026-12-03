"""Claude Code adapter: install paths, agent rendering and the plugins the global rules depend on.

Facts: skills/harness-common/topics/Claude Code.md.
"""
import json, os, subprocess
from pathlib import Path

BINARY = "claude"
# Tools an agent source may list. Agent and Task are spawn tools and never allowed (NFR-13).
TOOLS = ("Read", "Glob", "Grep", "Edit", "Write", "Bash", "WebFetch", "WebSearch", "Skill")
SPAWN_TOOLS = ("Agent", "Task")
# Plugins the global rules depend on: (name, marketplace source). Claude Code.md "Other plugins".
PLUGINS = (("frontend-design", "anthropics/claude-plugins-official"),)


class Failed(Exception):
    """A failed `claude` command. The message is one line."""


def paths(home):
    base = Path(home) / ".claude"
    return {"base": base, "agents": base / "agents", "skills": base / "skills", "instructions": base / "CLAUDE.md"}


def render_agent(meta, body, preamble):
    """Frontmatter `name`, `description` (double-quoted, Claude Code.md "Quirk: unquoted `: `"), `tools`.

    No `model` line: the tier is resolved per run (FR-AGT-02).
    """
    head = [f"name: {meta['name']}", f"description: {json.dumps(meta['description'])}",
            f"tools: {', '.join(meta['tools'])}"]
    return "---\n" + "\n".join(head) + "\n---\n\n" + preamble.strip() + "\n\n" + body


def run(args, home, timeout=60):
    """stdout of `claude <args>`, with HOME and the working folder set to `home`. Failed on error or timeout.

    In `home` the project settings are the user settings, so `enabled` in `plugin list` is the user's.
    stdin is closed, so a prompt fails instead of waiting.
    """
    try:
        done = subprocess.run([BINARY, *args], cwd=str(home), env=dict(os.environ, HOME=str(home)),
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Failed(f"claude {' '.join(args)} timed out after {timeout} s") from None
    except OSError as e:
        raise Failed(f"claude {' '.join(args)}: {e}") from None
    if done.returncode:
        last = (done.stderr.strip().splitlines() or [f"exit {done.returncode}"])[-1]
        raise Failed(f"claude {' '.join(args)} failed: {last}")
    return done.stdout


def plugin_state(name, home, runner=None):
    """'enabled', 'disabled' or 'missing', from the `claude plugin list --json` entries whose id is `name@...`."""
    try:
        entries = json.loads((runner or run)(["plugin", "list", "--json"], home))
    except ValueError:
        entries = None
    if not isinstance(entries, list):
        raise Failed("claude plugin list --json printed no JSON list")
    mine = [e for e in entries if isinstance(e, dict) and str(e.get("id", "")).split("@")[0] == name]
    if any(e.get("enabled") is True for e in mine):
        return "enabled"
    return "disabled" if mine else "missing"


def install_plugin(name, source, home, runner=None):
    """Install `name` at user scope from the marketplace at `source`, which is added when missing.

    The same command enables a user-scope install that was disabled (Claude Code.md "Other plugins").
    """
    (runner or run)(["plugin", "install", name, "--marketplace", source, "--scope", "user"], home, timeout=300)
