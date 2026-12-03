#!/usr/bin/python3
"""Writes a one-file HTML report of a project's pull requests: milestones, stacks, stage and blockers.

Usage:
  overview.py --area DIR [--label LABEL ...] [--search QUALIFIERS] [--pr N ...] [--repo OWNER/NAME]
              [--title TEXT] [--out FILE] [-v]

The PR set is the union of the PR numbers in the area README's "start here" tables, the PRs that carry a
--label or match --search, and every --pr. Structure comes from the notes table, the PR title prefix
(`[ABC M1-3]`), the PRs' base branches and an optional `<area>/prs.json`. Live data comes from gh.

Prints one line: `wrote <file>: <n> PRs, <counts by stage>; <k> need you (<s> s)`. -v adds one line
per PR. A gh failure prints `FAIL <cause>` and exits 1; bad arguments exit 2. Reads GitHub only.
"""
import argparse, html, json, re, sys, time
from datetime import datetime, timezone
from pathlib import Path

# -I drops the script's folder from sys.path; resolve() follows the skill link (topics/macOS Python.md).
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "harness-common" / "scripts"))
from github import Gh, GhError, checks, latest_checks, open_threads  # noqa: E402
from git import Git, GitError  # noqa: E402
from markdown import headings, split  # noqa: E402

TEMPLATE = Path(__file__).resolve().parent / "page.html"
GROUPING = "prs.json"
REPORT = "prs.html"

# Stages in pipeline order. `ci` holds a non-draft PR whose checks run or fail.
STAGES = [
    ("draft", "Draft"), ("ci", "CI"), ("review", "Review"), ("ready", "Ready to queue"), ("queue", "In queue"),
    ("merged", "Merged"), ("qa", "On QA"), ("released", "Released"),
]
STAGE_LABEL = dict(STAGES, closed="Closed")
KNOWN_ONLY_FROM_NOTES = ("qa", "released")
MERGED_STAGES = ("merged", "qa", "released")  # dimmed in the lists: nothing left to do on GitHub

PREFIX = re.compile(r"\bM(\d+)-([A-Za-z0-9]+)\b")
TITLE_PREFIX = re.compile(r"^\s*\[([^\]]*)\]\s*")
PR_REF = re.compile(r"#(\d{1,9})\b")
BASE_NOTE = re.compile(r"\bbase\s+(#\d+|M\d+-[A-Za-z0-9]+\b|`[^`]+`|[A-Za-z0-9][\w./-]*[\w/])")
STACK_NOTE = re.compile(r"\bstack\s+#?(\d+)\b")
STACK_NAME = re.compile(r"\b([A-Za-z][A-Za-z-]+)\s+stack\b")
NOT_A_NAME = {"the", "a", "an", "this", "that", "same", "one", "each", "whole", "full", "github", "its", "our",
              "new", "old", "of", "in", "on", "to", "from", "and", "or", "gh", "whose", "which", "per"}
TICKET = re.compile(r"\b[A-Z][A-Z0-9]+-\d+\b")  # tracker ids such as ABC-12; other notes text is not shown
SHARD = re.compile(r"^(.*?)\s*\((\d+)\)$")


# ---------- inputs: notes table, grouping file ----------

def table_rows(lines):
    """[(header cells, row cells)] of every Markdown table in `lines`, outside fences."""
    rows, header, in_fence = [], None, False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            header = None
            continue
        if in_fence or not stripped.startswith("|"):
            header = None
            continue
        cells = [c.strip() for c in stripped.strip("|").split("|")]
        if header is None:
            header = [c.lower() for c in cells]
        elif all(re.fullmatch(r":?-{2,}:?", c) for c in cells if c):
            continue
        else:
            rows.append((header, cells))
    return rows


def start_here_lines(lines):
    """(lines of every section whose heading says "start here", the other lines). With no such section,
    every line is in the first part."""
    found = headings(lines)
    inside = set()
    for position, (start, level, title) in enumerate(found):
        if "start here" in title.lower():
            end = next((i for i, lvl, _ in found[position + 1:] if lvl <= level), len(lines))
            inside.update(range(start, end))
    if not inside:
        return lines, []
    return ([line for i, line in enumerate(lines) if i in inside],
            [line if i not in inside else "" for i, line in enumerate(lines)])


def stack_name_of(cell):
    """"Backend" from a "backend stack 12" or "frontend stack bottom" note, else None."""
    for match in STACK_NAME.finditer(cell):
        word = match.group(1).lower()
        if word not in NOT_A_NAME:
            return word[0].upper() + word[1:]
    return None


def parse_base(text):
    """A base named in notes: a PR number (int), a prefix ("M1-2" as ("M1", "2")), a branch (str), or None."""
    text = (text or "").strip().strip("`").strip()
    if not text:
        return None
    number = PR_REF.match(text)
    if number:
        return int(number.group(1))
    prefix = PREFIX.fullmatch(text)
    if prefix:
        return (f"M{prefix.group(1)}", prefix.group(2))
    return text


def column(header, cells, *names):
    for index, name in enumerate(header):
        if index < len(cells) and any(name == n or name.startswith(n + " ") for n in names):
            return cells[index]
    return ""


def parse_notes(text):
    """{number: {prefix, ticket, base, stack, status, primary}} from the README tables
    (attack-plan-milestone-execute layout: prefix, PR, ticket, branch, base, status).

    Each row gives one PR: the first `#N` of its PR column, else of the first cell that holds one. The base is
    the base column, else a "base <M1-2 | #N | branch>" note in any cell; the stack is a "stack <id>" note.
    Rows under a "start here" heading come first and name the PRs (`primary`); rows of the other tables only
    fill fields those left empty, so an older workstream table still gives the stack of a merged PR.
    """
    notes = {}
    first, rest = start_here_lines(split(text))
    for primary, lines in ((True, first), (False, rest)):
        for header, cells in table_rows(lines):
            pr_cell = column(header, cells, "pr", "pull request")
            match = PR_REF.search(pr_cell) or next((m for m in map(PR_REF.search, cells) if m), None)
            if not match:
                continue
            number = int(match.group(1))
            prefix = next((m for m in map(PREFIX.search, cells) if m), None)
            base = parse_base(column(header, cells, "base"))
            if base is None:
                said = next((m for m in map(BASE_NOTE.search, cells) if m), None)
                base = parse_base(said.group(1)) if said else None
            stack = next((m.group(1) for m in map(STACK_NOTE.search, cells) if m), None)
            stack_name = next((n for n in (stack_name_of(c) for c in cells) if n), None)
            fields = {
                "prefix": prefix and (f"M{prefix.group(1)}", prefix.group(2)),
                "ticket": column(header, cells, "ticket").strip("` ") or None,
                "base": base, "stack": stack, "stack_name": stack_name,
                "status": column(header, cells, "status", "state") or None,
            }
            if number not in notes:
                notes[number] = dict(fields, primary=primary)
            else:
                for key, value in fields.items():
                    if notes[number].get(key) is None:
                        notes[number][key] = value
    return notes


def load_grouping(path):
    """The optional grouping file: {"milestones": {"M1": [numbers]}, "stages": {"on QA": [..], "released": [..]}}.

    Returns ({number: milestone}, {number: "qa"|"released"}). A missing file is empty; a bad one raises ValueError.
    """
    if not path.exists():
        return {}, {}
    data = json.loads(path.read_text())
    if not isinstance(data, dict):
        raise ValueError(f"{path.name}: expected an object")
    milestones, stages = {}, {}
    for milestone, numbers in (data.get("milestones") or {}).items():
        for n in numbers:
            milestones[int(n)] = milestone
    for key, numbers in (data.get("stages") or {}).items():
        stage = {"on qa": "qa", "qa": "qa", "released": "released"}.get(key.lower())
        if not stage:
            raise ValueError(f"{path.name}: unknown stage {key!r}, use \"on QA\" or \"released\"")
        for n in numbers:
            stages[int(n)] = stage
    return milestones, stages


def notes_stage(status):
    """"qa" or "released" when the notes status says so, else None."""
    status = (status or "").lower()
    if re.search(r"\breleased\b", status):
        return "released"
    if re.search(r"\bon qa\b", status):
        return "qa"
    return None


# ---------- the model ----------

def title_prefix(title):
    """((milestone, order) or None, title without the bracket prefix)."""
    match = TITLE_PREFIX.match(title)
    if not match:
        return None, title
    found = PREFIX.search(match.group(1))
    if not found:
        return None, title
    return (f"M{found.group(1)}", found.group(2)), title[match.end():]


def order_key(order):
    if order is None:
        return (10**6, "")
    return (int(order), "") if order.isdigit() else (10**5, order)


def is_integration(pr):
    """A QA integration PR: prefix order that is not a number (`M1-QA`), or a title that says do not merge."""
    order = pr["order"]
    return bool(order and not order.isdigit()) or "do not merge" in pr["title"].lower()


def short_checks(names):
    """Failing check names, shards folded: `Ruby tests (0)` .. `(37)` -> `Ruby tests (38 shards)`."""
    groups, plain = {}, []
    for name in names:
        match = SHARD.match(name)
        if match:
            groups.setdefault(match.group(1), []).append(name)
        else:
            plain.append(name)
    out = []
    for name in plain:
        if name in groups:
            groups[name].append(name)
        else:
            out.append(name)
    for base, members in groups.items():
        out.append(members[0] if len(members) == 1 else f"{base} ({len(members)} shards)")
    return sorted(out, key=str.lower)


def blockers(pr, detail):
    """[(level, text)] for an open PR, level "red" or "amber"."""
    found = []
    if detail:
        pending, failing = checks(detail["rollup"])
        if failing:
            names = short_checks(failing)
            shown = ", ".join(names[:4]) + (f" and {len(names) - 4} more" if len(names) > 4 else "")
            found.append(("red", f"CI failing: {shown}"))
        elif not detail["rollup"]:
            found.append(("amber", "no checks yet"))
        if detail.get("merge_state") == "DIRTY":
            found.append(("red", "conflicts with its base"))
        # "Behind its base" is never shown: stacks and the merge queue bring the base in anyway.
    if pr["review_decision"] == "CHANGES_REQUESTED":
        found.append(("red", "changes requested"))
    last_queue = next((e for e in reversed(pr["events"]) if e["kind"] in ("queued", "unqueued")), None)
    if not pr["queue"] and last_queue and last_queue["kind"] == "unqueued" and last_queue.get("reason") != "merged":
        reason = (last_queue.get("reason") or "").replace("_", " ").lower()
        found.append(("red", "removed from the merge queue" + (f": {reason}" if reason else "")))
    # Threads the PR's author started are notes for reviewers: never a blocker (github.open_threads).
    unresolved = open_threads(pr["threads"], pr.get("author"))
    if unresolved:
        human = sum(1 for t in unresolved if not t["is_bot"])
        more = "+" if pr.get("threads_partial") else ""
        found.append(("amber", f"{len(unresolved)}{more} open review thread{'s' if len(unresolved) != 1 else ''}"
                      + (f" ({human} from people)" if human and human != len(unresolved) else
                         " (from people)" if human else " (from bots)")))
    # Pending reviewers are no chip: they are the reason line under Waiting ("review by ana").
    found.sort(key=lambda b: b[0] != "red")
    return found


def stage_of(pr, detail, default, extra):
    """The PR's stage key, and for a closed PR the reason."""
    if pr["state"] == "MERGED":
        if default and pr["base"] != default:
            return "closed", f"merged into {pr['base']}, not {default}"
        return extra or "merged", None
    if pr["state"] == "CLOSED":
        return "closed", "closed without merging"
    if pr["queue"]:
        return "queue", None
    if pr["draft"]:
        return "draft", None
    pending, failing = checks(detail["rollup"]) if detail else (False, [])
    if pending or failing:
        return "ci", None
    if pr["review_decision"] == "APPROVED" or (pr["review_decision"] is None and not pr["requested"]):
        return "ready", None
    return "review", None


CATEGORY_WORD = {"needs": "Needs you", "running": "Running", "waiting": "Waiting", "draft": "Draft",
                 "merged": "Merged", "closed": "Closed"}


def ordinal(n):
    return f"{n}{'th' if 10 <= n % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def running_checks(rollup):
    """Names of the checks whose newest run has not finished, in rollup order."""
    names = []
    for item in latest_checks(rollup):
        unfinished = item.get("status") != "COMPLETED" if "status" in item else item.get("state") in ("PENDING",
                                                                                                         "EXPECTED")
        name = item.get("name") or item.get("context")
        if unfinished and name not in names:
            names.append(name)
    return names


def running_reason(rollup):
    """`tests`, or `3 checks`: the reason line under Running."""
    names = running_checks(rollup)
    return names[0] if len(names) == 1 else f"{len(names)} checks"


def category(row, detail):
    """(category, reason line): what the PR asks of you, one per PR, the first that applies wins
    (storyboard-states.html, option C, decided 2026-11-30).

    needs:   a review thread from anyone but the author, changes requested, a conflict, removed from the merge
             queue, red CI out of draft; approved (or no review required) with green checks, out of the queue,
             not on an open PR ("queue it"); a draft with green checks, nothing running, no open thread, that is
             the lowest open PR of its stack ("mark it ready"). Red CI on a draft is not yours: the agent on the draft fixes it.
    running: in the merge queue, or any check not finished (queued, pending, expected, in progress; a review
             bot's included), on a draft too. A rerun of a red check is running: flaky red is never guessed.
    waiting: reviewers requested and not answered, or sitting on a PR below that is still open.
    draft:   any other draft. merged / closed: done.
    """
    if row["stage"] in MERGED_STAGES:
        return "merged", ""
    if row["stage"] == "closed":
        return "closed", row["closed_reason"] or ""
    rollup = detail["rollup"] if detail else []
    if row["integration"]:  # never reviewed, queued or merged: only a conflict or red CI asks for you
        pending, failing = checks(rollup)
        if (detail and detail.get("merge_state") == "DIRTY") or (failing and not row["draft"]):
            return "needs", ""
        # A QA deploy counts as running only when it shows as a check; a draft's checks run too.
        return ("running", running_reason(rollup)) if pending else ("draft", "")
    pending, failing = checks(rollup)
    draft = row["draft"]
    others = open_threads(row["threads"], row.get("author"))
    conflict = bool(detail) and detail.get("merge_state") == "DIRTY"
    unqueued = any(text.startswith("removed from the merge queue") for _, text in row["blockers"])
    if others or row["review_decision"] == "CHANGES_REQUESTED" or conflict or unqueued or (failing and not draft):
        return "needs", ""
    if row["queue"]:
        position = row["queue"].get("position")
        return "running", f"merge queue, {ordinal(position)}" if position else "merge queue"
    if pending:  # any check not finished (queued, pending, in progress, a review bot's), on a draft too
        return "running", running_reason(rollup)
    if draft:
        # A green draft is yours only as the lowest open PR of its stack: everything below it merged.
        below = row.get("parent")
        if rollup and not failing and (below is None or below["state"] != "OPEN"):
            return "needs", "mark it ready"
        return "draft", ""
    if row["requested"]:
        return "waiting", "review by " + ", ".join(row["requested"])
    parent = row.get("parent")
    if parent is not None and parent["state"] == "OPEN":
        return "waiting", f"on {ref(parent) or '#' + str(parent['number'])}"
    if row["review_decision"] in ("APPROVED", None):
        return "needs", "queue it"
    return "waiting", "review"


def build(prs, details, notes, grouping, default):
    """The report model: {"milestones": [{name, groups: [{kind, title, rows}]}], "rows": [...]}."""
    group_ms, group_stage = grouping
    rows = []
    for pr in prs:
        note = notes.get(pr["number"], {})
        prefix, title = title_prefix(pr["title"])
        prefix = prefix or note.get("prefix")
        milestone = prefix[0] if prefix else group_ms.get(pr["number"])
        row = dict(pr, title=title, milestone=milestone, order=prefix[1] if prefix else None,
                   ticket=note.get("ticket"), note_base=note.get("base"), note_stack=note.get("stack"),
                   note_stack_name=note.get("stack_name"))
        extra = group_stage.get(pr["number"]) or notes_stage(note.get("status"))
        row["stage"], row["closed_reason"] = stage_of(pr, details.get(pr["number"]), default, extra)
        row["blockers"] = blockers(pr, details.get(pr["number"])) if pr["state"] == "OPEN" else []
        row["integration"] = is_integration(row)
        if row["integration"]:  # a QA integration PR is never reviewed or merged: only red CI or a conflict matter
            row["blockers"] = [b for b in row["blockers"] if b[1].startswith(("CI failing", "conflicts"))]
        rows.append(row)
    link_parents(rows, default)
    for row in rows:  # after the links: Waiting reads the PR below
        row["category"], row["reason"] = category(row, details.get(row["number"]))
    milestones = {}
    for row in rows:
        milestones.setdefault(row["milestone"], []).append(row)
    ordered = sorted(milestones, key=lambda m: (m is None, int(m[1:]) if m and m[1:].isdigit() else 10**6, m or ""))
    return {"rows": rows, "milestones": [{"name": m, "groups": groups(milestones[m])} for m in ordered]}


def link_parents(rows, default):
    """Sets row["parent"], the PR this one sits on. The notes come first, since GitHub retargets the next PR
    to the default branch once one merges: the notes base (`M1-2`, `#N`, a branch, or the default branch for
    a stack bottom), else the PR before it in merge order with the same "stack <id>" note. Only when the notes
    say nothing: the PR whose head is this PR's base on GitHub, now or before a retarget."""
    live = [r for r in rows if r["stage"] != "closed"]
    by_head = {}
    for row in sorted(live, key=lambda r: r["state"] != "OPEN"):
        by_head.setdefault(row["head"], row)
    by_number = {r["number"]: r for r in live}
    by_ref = {(r["milestone"], r["order"]): r for r in live if r["milestone"] and r["order"]}

    def from_notes(row):
        """(parent, the notes decided)."""
        base = row["note_base"]
        if base is not None:
            if base == default:
                return None, True
            found = (by_number.get(base) if isinstance(base, int) else
                     by_ref.get(base) if isinstance(base, tuple) else by_head.get(base))
            if found is not None:
                return found, True
        if row["note_stack"] and row["order"] and row["order"].isdigit():
            earlier = [r for r in live if r is not row and r["note_stack"] == row["note_stack"]
                       and r["milestone"] == row["milestone"] and r["order"] and r["order"].isdigit()
                       and int(r["order"]) < int(row["order"])]
            if earlier:
                return max(earlier, key=lambda r: int(r["order"])), True
        return None, False  # silent, or a base outside the PR set: GitHub decides

    for row in rows:
        row["parent"] = None
        if row["stage"] == "closed":
            continue
        parent, decided = from_notes(row)
        if not decided:
            refs = [row["base"]] + [e["previous"] for e in reversed(row["events"]) if e["kind"] == "base"]
            parent = next((by_head[ref] for ref in refs if ref and ref != default and ref in by_head), None)
        row["parent"] = parent if parent is not row else None
    for row in rows:  # refuse a loop
        seen, walk = {row["number"]}, row["parent"]
        while walk is not None:
            if walk["number"] in seen:
                row["parent"] = None
                break
            seen.add(walk["number"])
            walk = walk["parent"]


def sort_key(row):
    return (order_key(row["order"]), row["number"])


def groups(members):
    """A milestone's groups: stacks and the not-stacked PRs in merge order, then QA integration, then closed."""
    closed = sorted((r for r in members if r["stage"] == "closed"), key=sort_key)
    integration = sorted((r for r in members if r["integration"] and r["stage"] != "closed"), key=sort_key)
    live = [r for r in members if r not in closed and r not in integration]
    inside = {id(r) for r in live}
    children = {}
    for row in live:
        parent = row["parent"]
        if parent is not None and id(parent) in inside:
            children.setdefault(id(parent), []).append(row)
    roots = [r for r in live if r["parent"] is None or id(r["parent"]) not in inside]
    stacks, singles = [], []
    for root in sorted(roots, key=sort_key):
        chain = []

        def walk(row, depth):
            row["depth"] = depth
            chain.append(row)
            kids = sorted(children.get(id(row), []), key=sort_key)
            for index, kid in enumerate(kids):
                walk(kid, depth + (1 if index else 0))

        walk(root, 0)
        if len(chain) > 1 or root["parent"] is not None:
            stacks.append(chain)
        else:
            singles.append(root)
    out = [{"kind": "stack", "rows": chain, "first": sort_key(chain[0])} for chain in stacks]
    if singles:
        out.append({"kind": "single", "rows": singles, "first": sort_key(singles[0])})
    out.sort(key=lambda g: g["first"])
    if integration:
        out.append({"kind": "integration", "rows": integration})
    if closed:
        out.append({"kind": "closed", "rows": closed})
    for group in out:
        for row in group["rows"]:
            row.setdefault("depth", 0)
    return out


def counts(rows):
    tally = {}
    for row in rows:
        if not row["integration"]:
            tally[row["stage"]] = tally.get(row["stage"], 0) + 1
    return tally


def attention(rows):
    """The PRs that need you, QA integration PRs left out, in milestone and merge order."""
    return sorted((r for r in rows if r.get("category") == "needs" and not r["integration"]),
                  key=lambda r: ((r["milestone"] is None, r["milestone"] or ""), sort_key(r)))


# ---------- rendering ----------

def e(text):
    return html.escape(str(text), quote=True)


def ref(row):
    return f"{row['milestone']}-{row['order']}" if row["milestone"] and row["order"] else ""


def ids(row):
    """`M1-10, #123, ABC-79`: the ids a person rarely needs, kept for the title's tooltip."""
    return ", ".join([x for x in [ref(row), f"#{row['number']}"] if x] + TICKET.findall(row["ticket"] or ""))


def pr_link(row, text=None, cls="title"):
    """The PR's title (or `text`) as the link to it, its ids in the native tooltip."""
    return f'<a class="{cls}" href="{e(row["url"])}" title="{e(ids(row))}">{e(text or row["title"])}</a>'


def card_classes(rows, i):
    """A run of open PRs in the tree sits on one white card ("card", with "card-first" and "card-last" at its
    ends); merged and closed PRs stay outside, as plain dimmed lines."""
    def is_open(j):
        return 0 <= j < len(rows) and rows[j]["state"] == "OPEN"
    if not is_open(i):
        return ""
    return " ".join(["card"] + (["card-first"] if not is_open(i - 1) else [])
                    + (["card-last"] if not is_open(i + 1) else []))


def render_row(row, card=""):
    """One PR row: the stage shape, the code, the title as the link, and on the right the one word that says
    what the PR asks of you (Needs you, Running, Waiting, Draft, Merged), in the same place on every row,
    with its reason line under it. Blockers on the line below the title. Only Needs you is loud (a red word
    and a solid edge, "needs"); Running has a turning ring; the rest are quiet. No number or ticket on the
    row: the headings give the place, the tooltip gives the ids."""
    stage, cat = row["stage"], row.get("category") or "draft"
    ring = '<span class="ring" aria-hidden="true"></span>' if cat == "running" else ""
    reason = row.get("reason") or ""
    blocks = "".join(f'<li class="{level}">{e(text)}</li>' for level, text in row["blockers"])
    kind = " merged" if stage in MERGED_STAGES else " open" if row["state"] == "OPEN" else ""
    kind += " needs" if cat == "needs" else ""
    return (
        f'<li class="pr grid s-{stage}{kind}{" " + card if card else ""}" data-depth="{row.get("depth", 0)}">'
        f'<span class="mark" title="{e(STAGE_LABEL[stage])}" aria-hidden="true"></span>'
        # The code first, like a Markdown inline code span, and the strongest thing on the row; also a link.
        + (pr_link(row, text=ref(row), cls="code") if ref(row) else '<span class="code none"></span>') +
        f'<span class="what">{pr_link(row)}</span>'
        f'<span class="stage c-{cat}">{ring}{e(CATEGORY_WORD[cat])}</span>'
        # The reason sits on the chip line, under the word, so it adds no height to the row.
        + (f'<span class="why">{e(reason)}</span>' if reason else "")
        # An open row always has its chip line, empty when nothing blocks it, so every open row is as tall.
        + (f'<ul class="blockers">{blocks}</ul>' if blocks else
           '<ul class="blockers empty" aria-hidden="true"></ul>' if row["state"] == "OPEN" else "")
        + "</li>"
    )



def level_counts(rows):
    """`N need you, N open, N merged` for a project or a milestone. QA integration and closed PRs left out."""
    rows = [r for r in rows if not r["integration"] and r["stage"] != "closed"]
    merged = sum(1 for r in rows if r["stage"] in MERGED_STAGES)
    needs = sum(1 for r in rows if r.get("category") == "needs")
    return f"{needs} need{'s' if needs == 1 else ''} you, {len(rows) - merged} open, {merged} merged"


def name_stacks(model):
    """Sets group["name"] on each stack: the notes' stack name ("backend stack 12" gives Backend), else the
    name of the stack its bottom sits on, else None."""
    name_of = {}
    for milestone in model["milestones"]:
        for group in milestone["groups"]:
            if group["kind"] == "stack":
                name = next((r["note_stack_name"] for r in group["rows"] if r.get("note_stack_name")), None)
                parent = group["rows"][0]["parent"]
                if name is None and parent is not None:
                    name = name_of.get(parent["number"])
                group["name"] = name
                for row in group["rows"]:
                    name_of[row["number"]] = name
            # A row's place ("M1 Backend"): the text of the link a stack head shows to the stack it sits on.
            for row in group["rows"]:
                where = (group.get("name") or (head_name(group) if group["kind"] == "stack" else None)
                         or {"single": "not stacked", "integration": "QA integration", "closed": "closed"}.get(
                             group["kind"], ""))
                row["place"] = " ".join(x for x in [milestone["name"], where] if x)


def head_name(group):
    """A stack's name for its head: its own, else `On <base>` after the PR it sits on, else "Stack"."""
    parent = group["rows"][0]["parent"]
    if group.get("name"):
        return group["name"]
    if parent is not None:
        return f"On {ref(parent)}" if ref(parent) else f"On #{parent['number']}"
    return "Stack"


def group_title(group):
    """The stack level's head: its name, then its prefix range and what it sits on, quieter."""
    rows = group["rows"]
    if group["kind"] != "stack":
        name = {"single": "Not stacked", "integration": "QA integration, never merged",
                "closed": "Closed or replaced"}[group["kind"]]
        return f'<span class="name">{name}</span>'
    # No ids and no count in the head: only what it sits on, as a link, in the stage-word column.
    span = ""
    parent = rows[0]["parent"]
    name = e(head_name(group))
    if parent is not None and group.get("name"):
        span = f'on {pr_link(parent, text=parent.get("place") or parent["title"], cls="on")}'
    elif parent is not None:  # named after its base: the name is the link
        name = f'On {pr_link(parent, text=head_name(group)[3:], cls="on")}'
    return f'<span class="name">{name}</span>' + (f'<span class="span">{span}</span>' if span else "")


SEGMENT_TIP = {"draft": ("draft", "drafts"), "ci": ("in CI", "in CI"), "review": ("in review", "in review"),
               "ready": ("ready to queue", "ready to queue"), "queue": ("in queue", "in queue"),
               "merged": ("merged", "merged"), "qa": ("on QA", "on QA"), "released": ("released", "released")}


def stage_tip(key, n):
    """`15 drafts`, `1 in review`: the native tooltip of one bar segment."""
    one, many = SEGMENT_TIP[key]
    return f"{n} {one if n == 1 else many}"


def strip(tally):
    """The stage bar alone: one segment per stage that has PRs, its count in a native tooltip. No legend."""
    shown = [key for key, _ in STAGES if tally.get(key)]
    bar = "".join(f'<span class="seg s-{k}" style="flex:{tally[k]}" title="{e(stage_tip(k, tally[k]))}"></span>'
                  for k in shown)
    label = ", ".join(stage_tip(k, tally[k]) for k in shown)
    return f'<div class="track" role="img" aria-label="{e(label)}">{bar}</div>'


def render(model, meta):
    rows = model["rows"]
    tally = counts(rows)
    known = {r["stage"] for r in rows} | set(meta.get("known_stages", ()))
    track = strip(tally)
    name_stacks(model)
    parts = []
    # Project > milestone > stack > PR: a section head, then a named group, then rows on a 1px tree guide.
    # Nothing collapses, and there is no separate attention list: a PR that needs attention is marked where
    # it stands, in the tree (render_row's "attn" marker).
    for milestone in model["milestones"]:
        ms_rows = [r for g in milestone["groups"] for r in g["rows"]]
        live = [r for r in ms_rows if not r["integration"] and r["stage"] != "closed"]
        settled = bool(live) and all(r["stage"] in MERGED_STAGES for r in live)
        name = milestone["name"] or "No milestone"
        groups_html = []
        for group in milestone["groups"]:
            items = "".join(render_row(r, card=card_classes(group["rows"], i)) for i, r in enumerate(group["rows"]))
            all_merged = all(r["stage"] in MERGED_STAGES for r in group["rows"])
            groups_html.append(
                f'<div class="group g-{group["kind"]}{" all-merged" if all_merged else ""}">'
                f'<h3 class="grid">{group_title(group)}</h3>'
                f'<ul class="rows{" tree" if group["kind"] == "stack" else ""}">{items}</ul></div>')
        parts.append(
            f'<section class="milestone{" all-merged" if settled else ""}">'
            f'<header class="grid"><h2>{e(name)}</h2>'
            f'<span class="counts">{level_counts(ms_rows)}</span>'
            f'</header>{"".join(groups_html)}</section>')
    unknown = [STAGE_LABEL[k] for k in KNOWN_ONLY_FROM_NOTES if k not in known]
    notes_line = (f'{" and ".join(unknown)}: GitHub does not know these. Mark them in the notes table status '
                  f'or in <code>{GROUPING}</code> beside this file.') if unknown else ""
    integration = sum(1 for r in rows if r["integration"])
    track = (f'<div class="trackrow grid"><div class="bar">{track}'
             f'<span class="counts">{level_counts(rows)}</span></div></div>')
    sub = (f'{len(rows) - integration} pull requests'
           + (f' and {integration} QA integration PR{"s" if integration != 1 else ""}' if integration else "")
           + f' in <a href="https://github.com/{e(meta["repo"])}">{e(meta["repo"])}</a>, read {e(meta["when"])}')
    page = TEMPLATE.read_text()
    replacements = {
        "{{title}}": e(meta["title"]), "{{sub}}": sub, "{{track}}": track, "{{body}}": "".join(parts),
        "{{command}}": e(meta["command"]), "{{unknown}}": notes_line,
    }
    for key, value in replacements.items():
        page = page.replace(key, value)
    return page


# ---------- the run ----------

# The opt-in phrase of harness-common references/state.md "Private state".
OPT_IN = "Commit `{}`"


def notes_committed(git, top):
    """True when the project commits `.ai-notes/`: its AGENTS.md or CLAUDE.md opts in, or git tracks the folder."""
    phrase = OPT_IN.format(".ai-notes/")
    if any(phrase in (top / name).read_text(errors="replace") for name in ("AGENTS.md", "CLAUDE.md")
           if (top / name).is_file()):
        return True
    _, tracked = git.call("ls-files", "--", ".ai-notes/")
    return bool(tracked.strip())


def ensure_excluded(path):
    """Keeps the report out of git when git would track `path`. Returns the pattern added to info/exclude, or None.

    The pattern is `.ai-notes/` (private state, references/state.md), or the report alone when the project
    commits its notes. One exclude file covers every worktree (topics/git.md). Outside a repository nothing happens.
    """
    git = Git(cwd=str(path.parent))
    try:
        code, _ = git.call("check-ignore", "-q", str(path), ok=(0, 1))
        if code == 0:
            return None
        _, top = git.call("rev-parse", "--show-toplevel")
        top = Path(top.strip()).resolve()
        _, exclude = git.call("rev-parse", "--path-format=absolute", "--git-path", "info/exclude")
        relative = path.resolve().relative_to(top)
        notes = ".ai-notes" in relative.parts and not notes_committed(Git(cwd=str(top)), top)
    except GitError:
        return None
    pattern = ".ai-notes/" if notes else "/" + relative.as_posix()
    exclude = Path(exclude.strip())
    exclude.parent.mkdir(parents=True, exist_ok=True)
    text = exclude.read_text() if exclude.exists() else ""
    exclude.write_text(text + ("" if not text or text.endswith("\n") else "\n") + pattern + "\n")
    return pattern


def collect(gh, repo, numbers, labels, search):
    """(default branch, [PR], {number: detail}, [missing numbers]). Details only for open PRs."""
    found, default = {}, None
    queries = [f'label:"{label}"' for label in labels] + ([search] if search else [])
    for query in queries:
        branch, items = gh.search_prs(repo, query)
        default = default or branch
        found.update((item["number"], item) for item in items)
    rest = [n for n in numbers if n not in found]
    missing = []
    if rest:
        branch, items, missing = gh.prs_by_number(repo, rest)
        default = default or branch
        found.update((item["number"], item) for item in items)
    prs = list(found.values())
    details = gh.pr_details(repo, [(p["number"], p["head"]) for p in prs if p["state"] == "OPEN"])
    return default, prs, details, missing


def summary(model, path, seconds, missing, excluded):
    tally = counts(model["rows"])
    word = {"ci": "CI", "qa": "on QA"}
    parts = [f"{word.get(k, STAGE_LABEL[k].lower())} {tally[k]}" for k in [s for s, _ in STAGES] + ["closed"] if tally.get(k)]
    integration = sum(1 for r in model["rows"] if r["integration"])
    if integration:
        parts.append(f"QA integration {integration}")
    line = (f"wrote {path}: {sum(tally.values())} PRs, {', '.join(parts) or 'none'}; "
            f"{len(attention(model['rows']))} need you ({seconds:.0f} s)")
    if missing:
        line += f"; not found: {', '.join('#%d' % n for n in missing)}"
    if excluded:
        line += f"; added {excluded} to .git/info/exclude"
    return line


def verbose_lines(model):
    for milestone in model["milestones"]:
        for group in milestone["groups"]:
            for row in group["rows"]:
                text = "; ".join(t for _, t in row["blockers"])
                said = CATEGORY_WORD[row["category"]].lower() + (f" ({row['reason']})" if row["reason"] else "")
                yield (f"#{row['number']} {ref(row) or '-'} {group['kind']} {row['stage']} {said}"
                       + (f" | {text}" if text else ""))


def parse_args(argv):
    parser = argparse.ArgumentParser(prog="overview.py", description="Write the PR overview of a project.")
    parser.add_argument("--area", required=True, help="the notes area folder, .ai-notes/<area>")
    parser.add_argument("--label", action="append", default=[], help="PRs that carry this label (repeatable)")
    parser.add_argument("--search", help="more GitHub search qualifiers, for example 'author:@me head:feature-'")
    parser.add_argument("--pr", action="append", type=int, default=[], help="one more PR number (repeatable)")
    parser.add_argument("--repo", help="OWNER/NAME, default the repository of the current folder")
    parser.add_argument("--title", help="the report title, default the area README's first heading")
    parser.add_argument("--out", help=f"the report file, default <area>/{REPORT}")
    parser.add_argument("-v", "--verbose", action="store_true", help="one line per PR after the summary")
    return parser.parse_args(argv)


def main(argv=None, gh=None, now=None, clock=time.monotonic):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    started = clock()
    area = Path(args.area)
    if not area.is_dir():
        print(f"FAIL no notes area at {area}")
        return 2
    readme = area / "README.md"
    text = readme.read_text() if readme.exists() else ""
    notes = parse_notes(text)
    try:
        grouping = load_grouping(area / GROUPING)
    except ValueError as error:
        print(f"FAIL {error}")
        return 2
    named = {n for n, note in notes.items() if note["primary"]}  # other tables only fill fields
    numbers = sorted(named | set(args.pr) | set(grouping[0]) | set(grouping[1]))
    if not numbers and not args.label and not args.search:
        print("FAIL no PRs: keep a PR table in the area README, or pass --label, --search or --pr")
        return 2
    gh = gh or Gh()
    try:
        repo = args.repo or gh.repo()
        default, prs, details, missing = collect(gh, repo, numbers, args.label, args.search)
    except GhError as error:
        print(f"FAIL {error}")
        return 1
    model = build(prs, details, notes, grouping, default)
    title = args.title or next((t for _, level, t in headings(split(text)) if level == 1), area.name)
    when = (now or datetime.now(timezone.utc).astimezone()).strftime("%-d %b %Y, %H:%M")
    command = "overview.py " + " ".join(
        [f"--area {args.area}"] + [f"--label '{l}'" for l in args.label]
        + ([f"--search '{args.search}'"] if args.search else []) + [f"--pr {n}" for n in args.pr]
        + ([f"--repo {args.repo}"] if args.repo else []) + ([f"--title '{args.title}'"] if args.title else []))
    known = set(grouping[1].values()) | {notes_stage(n.get("status")) for n in notes.values()} - {None}
    out = Path(args.out) if args.out else area / REPORT
    out.write_text(render(model, {"title": title, "repo": repo, "when": when, "command": command,
                                  "known_stages": known}))
    excluded = ensure_excluded(out)
    print(summary(model, out, clock() - started, missing, excluded))
    if args.verbose:
        for line in verbose_lines(model):
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
