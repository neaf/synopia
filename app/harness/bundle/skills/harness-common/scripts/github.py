#!/usr/bin/python3
"""GitHub adapter over the `gh` CLI: one runner, `GhError`, the paginated pull request snapshot, one thread, reply, resolve.

Facts: skills/harness-common/topics/GitHub.md. Library only, no CLI. Every gh failure raises GhError with
one line that names the cause.
"""
import json, shutil, subprocess

BINARY = "gh"
PAGE = 100  # a GraphQL connection takes `first` up to 100 (GitHub.md "Quirk: lists stop at 100")

CHECKS = """
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        contexts(first: %d, after: $checks) { pageInfo { hasNextPage endCursor } nodes {
          __typename
          ... on CheckRun { name status conclusion startedAt checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state createdAt }
        } } } } } }""" % PAGE
REVIEWS = """
      reviews(first: %d, after: $reviews) { pageInfo { hasNextPage endCursor } nodes {
        state author { __typename login } commit { oid }
      } }""" % PAGE
THREADS = """
      reviewThreads(first: %d, after: $threads) { pageInfo { hasNextPage endCursor } nodes {
        id isResolved path line comments(first: 1) { nodes { url body author { __typename login } } }
      } }""" % PAGE
PARTS = {"checks": CHECKS, "reviews": REVIEWS, "threads": THREADS}
THREAD = ("query($id: ID!) { node(id: $id) { __typename ... on PullRequestReviewThread { "
          "id isResolved path line pullRequest { number } "
          "comments(first: 1) { nodes { url body author { __typename login } } } } } }")
REPLY = ("mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply("
         "input: {pullRequestReviewThreadId: $id, body: $body}) { comment { url } } }")
RESOLVE = ("mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) "
           "{ thread { id isResolved } } }")

# The project overview (pr-overview). The list fields leave out checks and mergeStateStatus: on a large
# repository those make a page of 20 PRs time out (GitHub.md "Quirk: heavy fields time out").
LIST_PAGE = 50
DETAIL_CHUNK = 6
OVERVIEW_PR = """
      number title url state isDraft baseRefName headRefName mergedAt reviewDecision author { login }
      mergeQueueEntry { state position }
      reviewRequests(first: 20) { nodes { requestedReviewer { __typename
        ... on User { login } ... on Team { slug } ... on Bot { login } ... on Mannequin { login } } } }
      reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved
        comments(first: 1) { nodes { author { __typename login } } } } }
      timelineItems(last: 20, itemTypes: [BASE_REF_CHANGED_EVENT, ADDED_TO_MERGE_QUEUE_EVENT,
                                          REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes { __typename
        ... on BaseRefChangedEvent { previousRefName createdAt }
        ... on AddedToMergeQueueEvent { createdAt }
        ... on RemovedFromMergeQueueEvent { createdAt reason } } }"""
SEARCH = ("query($owner: String!, $name: String!, $q: String!, $after: String) {\n"
          "  repository(owner: $owner, name: $name) { defaultBranchRef { name } }\n"
          "  search(query: $q, type: ISSUE, first: %d, after: $after) { pageInfo { hasNextPage endCursor }\n"
          "    nodes { ... on PullRequest {%s\n    } } } }") % (LIST_PAGE, OVERVIEW_PR)
CHECK_NODES = """nodes { __typename
          ... on CheckRun { name status conclusion startedAt checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state createdAt } }"""


def literal(value):
    """A GraphQL string literal. JSON escapes are valid GraphQL escapes."""
    return json.dumps(value)


def is_timeout(error):
    """A gateway timeout from GitHub: the query was too heavy, a smaller one may pass."""
    return any(code in str(error) for code in ("HTTP 502", "HTTP 504"))


def overview_item(node):
    """One PR of the overview list in a flat shape."""
    requests = []
    for request in (node.get("reviewRequests") or {}).get("nodes") or []:
        reviewer = request.get("requestedReviewer") or {}
        name = reviewer.get("login") or reviewer.get("slug")
        if name:
            requests.append(name)
    threads = node.get("reviewThreads") or {}
    events = []
    for event in (node.get("timelineItems") or {}).get("nodes") or []:
        kind = event.get("__typename")
        if kind == "BaseRefChangedEvent":
            events.append({"kind": "base", "previous": event.get("previousRefName"), "at": event.get("createdAt")})
        elif kind == "AddedToMergeQueueEvent":
            events.append({"kind": "queued", "at": event.get("createdAt")})
        elif kind == "RemovedFromMergeQueueEvent":
            events.append({"kind": "unqueued", "reason": event.get("reason"), "at": event.get("createdAt")})
    return {
        "number": node["number"], "title": node.get("title") or "", "url": node.get("url"),
        "state": node["state"], "draft": bool(node.get("isDraft")), "base": node.get("baseRefName"),
        "head": node.get("headRefName"), "merged_at": node.get("mergedAt"),
        "review_decision": node.get("reviewDecision"), "queue": node.get("mergeQueueEntry"),
        "requested": requests, "events": events, "author": (node.get("author") or {}).get("login"),
        "threads": [dict(zip(("login", "is_bot"), actor(((t.get("comments") or {}).get("nodes") or [{}])[0])),
                         resolved=t["isResolved"])
                    for t in threads.get("nodes") or []],
        "threads_partial": bool((threads.get("pageInfo") or {}).get("hasNextPage")),
    }


class GhError(Exception):
    """A failed gh call or an unreadable answer. The message is one line."""


def first_line(text):
    lines = (text or "").strip().splitlines()
    return lines[0] if lines else ""


def run(args, timeout=60):
    """stdout of `gh <args>`. GhError when gh is missing, fails or times out."""
    if not shutil.which(BINARY):
        raise GhError("gh not found on PATH")
    try:
        done = subprocess.run([BINARY, *args], capture_output=True, text=True, timeout=timeout,
                              stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise GhError(f"gh {args[0]} timed out after {timeout} s") from None
    except OSError as error:
        raise GhError(str(error)) from None
    if done.returncode:
        raise GhError(first_line(done.stderr) or f"gh exited with {done.returncode}")
    return done.stdout


def snapshot_query(parts):
    """The PR query for the named connections. Page reads ask only for the connections that have more."""
    variables = "$owner: String!, $name: String!, $number: Int!, " + ", ".join(f"${p}: String" for p in parts)
    body = "".join(PARTS[p] for p in parts)
    return (f"query({variables}) {{ repository(owner: $owner, name: $name) {{ pullRequest(number: $number) {{\n"
            f"      state headRefOid author {{ login }}{body}\n    }} }} }}")


def actor(node):
    """(login, is_bot) of an Actor. A deleted account is null: GitHub shows it as `ghost`."""
    author = node.get("author") or {}
    return author.get("login") or "ghost", author.get("__typename") == "Bot"


def check_item(node):
    """A rollup item in the shape watch.py reads: CheckRun keys or StatusContext keys."""
    if node.get("__typename") == "StatusContext":
        return {"context": node["context"], "state": node["state"], "createdAt": node.get("createdAt")}
    workflow_run = (node.get("checkSuite") or {}).get("workflowRun") or {}
    return {"name": node["name"], "workflowName": (workflow_run.get("workflow") or {}).get("name"),
            "status": node["status"], "conclusion": node.get("conclusion"), "startedAt": node.get("startedAt")}


FAILING_CONCLUSIONS = {"FAILURE", "TIMED_OUT", "STARTUP_FAILURE"}
FAILING_STATES = {"FAILURE", "ERROR"}
PENDING_STATES = {"PENDING", "EXPECTED"}
NEWEST = chr(0xFFFF)  # sorts after every timestamp


def is_check_run(item):
    return "status" in item or "conclusion" in item


def item_name(item):
    return item.get("name") or item.get("context")


def stamp(item):
    """Start time for picking the newest run. A queued run has none yet, so it is the newest (topics/GitHub.md)."""
    value = item.get("startedAt") if is_check_run(item) else item.get("createdAt")
    return NEWEST if not value or value.startswith("0001-") else value


def latest_checks(rollup):
    """One entry per (workflow, name): its newest run that was not cancelled, else its newest cancelled run.

    A cancelled run beside another run of the same check is a superseded duplicate (topics/GitHub.md).
    """
    newest = {}
    for item in rollup:
        key = (item.get("workflowName"), item_name(item))
        rank = (item.get("conclusion") != "CANCELLED", stamp(item))
        if key not in newest or rank >= newest[key][0]:
            newest[key] = (rank, item)
    return [item for _, item in newest.values()]


def checks(rollup):
    """Returns (pending, failing): whether a check still runs, and the sorted labels of the failing ones.

    A check whose only run is cancelled is failing, labelled `<name> (cancelled)`. Shared by feedback-watch
    and pr-overview. GitHub's own `statusCheckRollup.state` is not used: it counts superseded runs.
    """
    pending, failing = False, set()
    for item in latest_checks(rollup):
        if is_check_run(item):
            if item.get("status") != "COMPLETED":
                pending = True
            elif item.get("conclusion") in FAILING_CONCLUSIONS:
                failing.add(item_name(item))
            elif item.get("conclusion") == "CANCELLED":
                failing.add(f"{item_name(item)} (cancelled)")
        elif item.get("state") in PENDING_STATES:
            pending = True
        elif item.get("state") in FAILING_STATES:
            failing.add(item_name(item))
    return pending, sorted(failing)


def normalize_login(login):
    """REST names a bot `claude[bot]`, GraphQL `claude` (topics/GitHub.md)."""
    login = (login or "").lower()
    return login[: -len("[bot]")] if login.endswith("[bot]") else login


def is_author_note(thread, pr_author):
    """A thread the PR's own author started: a note for the reviewers, nothing to act on
    (topics/GitHub.md "Author notes are threads too"). Shared by feedback-watch and pr-overview."""
    return bool(pr_author) and normalize_login(thread.get("login")) == normalize_login(pr_author)


def open_threads(threads, pr_author):
    """The unresolved threads someone other than the PR's author started, a person or a bot."""
    return [t for t in threads if not t["resolved"] and not is_author_note(t, pr_author)]


def review_item(node):
    login, is_bot = actor(node)
    return {"login": login, "is_bot": is_bot, "state": node["state"], "commit": (node.get("commit") or {}).get("oid")}


def thread_item(node):
    comments = (node.get("comments") or {}).get("nodes") or [{}]
    login, is_bot = actor(comments[0])
    return {"id": node["id"], "url": comments[0].get("url"), "resolved": node["isResolved"], "path": node.get("path"),
            "line": node.get("line"), "login": login, "is_bot": is_bot, "body": comments[0].get("body") or ""}


class Gh:
    """gh calls through one runner: runner(args) -> stdout, raises GhError. Tests pass a fake."""

    def __init__(self, runner=run):
        self.runner = runner

    def graphql(self, query, **variables):
        """`data` of one GraphQL call. Strings go as -f (raw), numbers as -F: -F reads `@file` values."""
        args = ["api", "graphql", "-f", f"query={query}"]
        for key, value in variables.items():
            if value is None:
                continue
            args += ["-F" if isinstance(value, int) else "-f", f"{key}={value}"]
        try:
            answer = json.loads(self.runner(args))
        except ValueError:
            raise GhError("gh api graphql printed no JSON") from None
        if answer.get("errors"):
            raise GhError("GraphQL: " + first_line(answer["errors"][0].get("message")))
        return answer.get("data") or {}

    def repo(self):
        """OWNER/NAME of the repository of the current folder."""
        name = self.runner(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).strip()
        if "/" not in name:
            raise GhError(f"gh repo view printed {name!r}, not OWNER/NAME")
        return name

    def pr_snapshot(self, repo, number):
        """State, head, rollup, reviews and threads of one PR, every page read.

        One call per round, plus one per connection page past 100 items (NFR-11).
        """
        owner, _, name = repo.partition("/")
        cursors = {part: None for part in PARTS}
        items = {part: [] for part in PARTS}
        state = head = author = None
        while cursors is not None:
            data = self.graphql(snapshot_query(list(cursors)), owner=owner, name=name, number=number, **cursors)
            try:
                pr = data["repository"]["pullRequest"]
                if pr is None:
                    raise GhError(f"no pull request #{number} in {repo}")
                if head is not None and pr["headRefOid"] != head:
                    raise GhError(f"#{number} head moved while its pages were read")
                state, head = pr["state"], pr["headRefOid"]
                author = (pr.get("author") or {}).get("login")
                more = {}
                for part in cursors:
                    connection = self.connection(pr, part, head, number)
                    items[part] += connection["nodes"]
                    if connection["pageInfo"]["hasNextPage"]:
                        more[part] = connection["pageInfo"]["endCursor"]
            except (KeyError, TypeError, IndexError) as error:
                raise GhError(f"unexpected GraphQL answer for #{number}: missing {error}") from None
            cursors = more or None
        return {
            "state": state, "head": head, "author": author,
            "rollup": [check_item(n) for n in items["checks"]],
            "reviews": [review_item(n) for n in items["reviews"]],
            "threads": [thread_item(n) for n in items["threads"]],
        }

    @staticmethod
    def connection(pr, part, head, number):
        if part == "reviews":
            return pr["reviews"] or {"nodes": [], "pageInfo": {"hasNextPage": False}}
        if part == "threads":
            return pr["reviewThreads"]
        commit = pr["commits"]["nodes"][0]["commit"]
        if commit["oid"] != head:
            raise GhError(f"#{number} head moved while it was read")
        rollup = commit["statusCheckRollup"]  # null before any check registers
        return rollup["contexts"] if rollup else {"nodes": [], "pageInfo": {"hasNextPage": False}}

    def search_prs(self, repo, qualifiers):
        """(default branch, [overview_item]) of the PRs `repo:<repo> is:pr <qualifiers>` finds, every page read.

        One call per 50 PRs. Checks and merge state come from `pr_details`.
        """
        owner, _, name = repo.partition("/")
        query = f"repo:{repo} is:pr {qualifiers}".strip()
        items, after, default = [], None, None
        while True:
            data = self.graphql(SEARCH, owner=owner, name=name, q=query, after=after)
            try:
                default = ((data["repository"] or {}).get("defaultBranchRef") or {}).get("name") or default
                search = data["search"]
                items += [overview_item(n) for n in search["nodes"] if n and "number" in n]
                if not search["pageInfo"]["hasNextPage"]:
                    return default, items
                after = search["pageInfo"]["endCursor"]
            except (KeyError, TypeError) as error:
                raise GhError(f"unexpected GraphQL answer for the search: missing {error}") from None

    def prs_by_number(self, repo, numbers):
        """(default branch, [overview_item], [missing numbers]) for PRs named by number, 25 per call."""
        owner, _, name = repo.partition("/")
        items, missing, default = [], [], None
        numbers = list(numbers)

        def ask(chunk):
            aliases = " ".join(f"p{n}: pullRequest(number: {int(n)}) {{{OVERVIEW_PR}\n    }}" for n in chunk)
            query = (f"query {{ repository(owner: {literal(owner)}, name: {literal(name)}) "
                     f"{{ defaultBranchRef {{ name }} {aliases} }} }}")
            return self.graphql(query).get("repository") or {}

        for start in range(0, len(numbers), 25):
            chunk = numbers[start:start + 25]
            try:
                answers = [(chunk, ask(chunk))]
            except GhError as error:
                # One unknown number fails the whole call (GitHub.md "Quirk: one missing PR fails the call").
                if "Could not resolve" not in str(error):
                    raise
                answers = []
                for n in chunk:
                    try:
                        answers.append(([n], ask([n])))
                    except GhError as one:
                        if "Could not resolve" not in str(one):
                            raise
                        missing.append(n)
            for asked, repository in answers:
                default = (repository.get("defaultBranchRef") or {}).get("name") or default
                for n in asked:
                    node = repository.get(f"p{n}")
                    (items.append(overview_item(node)) if node else missing.append(n))
        return default, items, missing

    def pr_details(self, repo, prs, chunk=DETAIL_CHUNK):
        """{number: {merge_state, rollup}} for open PRs given as [(number, head branch)].

        How far a head is behind its base is not read: stacks and the merge queue bring the base in anyway,
        so it is never something to act on. Calls hold `chunk` PRs; a gateway timeout halves the chunk and tries again. Checks past 100 are
        read with one more call per page.
        """
        owner, _, name = repo.partition("/")
        prs, out = list(prs), {}
        start, size = 0, max(1, chunk)
        while start < len(prs):
            part = prs[start:start + size]
            try:
                out.update(self.detail_chunk(owner, name, part))
            except GhError as error:
                if not is_timeout(error) or size == 1:
                    raise
                size = max(1, size // 2)
                continue
            start += len(part)
        return out

    def detail_chunk(self, owner, name, part):
        def rollup_part(after):
            cursor = f", after: {literal(after)}" if after else ""
            return (f"commits(last: 1) {{ nodes {{ commit {{ statusCheckRollup {{ contexts(first: {PAGE}{cursor}) "
                    f"{{ pageInfo {{ hasNextPage endCursor }} {CHECK_NODES} }} }} }} }} }}")

        def ask(fields_of):
            aliases = " ".join(f"p{n}: pullRequest(number: {int(n)}) {{ {fields_of(n, head)} }}" for n, head in todo)
            query = f"query {{ repository(owner: {literal(owner)}, name: {literal(name)}) {{ {aliases} }} }}"
            return self.graphql(query).get("repository") or {}

        def contexts(node, n):
            try:
                commits = node["commits"]["nodes"]
                rollup = commits[0]["commit"]["statusCheckRollup"] if commits else None
            except (KeyError, TypeError, IndexError) as error:
                raise GhError(f"unexpected GraphQL answer for #{n}: missing {error}") from None
            return rollup["contexts"] if rollup else {"nodes": [], "pageInfo": {"hasNextPage": False}}

        out, cursors, todo = {}, {}, list(part)
        repository = ask(lambda n, head: "mergeStateStatus " + rollup_part(None))
        for n, _ in part:
            node = repository.get(f"p{n}")
            if not node:
                raise GhError(f"no pull request #{n}")
            connection = contexts(node, n)
            out[n] = {"merge_state": node.get("mergeStateStatus"),
                      "rollup": [check_item(c) for c in connection["nodes"] if c]}
            if connection["pageInfo"]["hasNextPage"]:
                cursors[n] = connection["pageInfo"]["endCursor"]
        while cursors:
            todo = [(n, None) for n in cursors]
            repository = ask(lambda n, head: rollup_part(cursors[n]))
            more = {}
            for n in cursors:
                connection = contexts(repository.get(f"p{n}") or {}, n)
                out[n]["rollup"] += [check_item(c) for c in connection["nodes"] if c]
                if connection["pageInfo"]["hasNextPage"]:
                    more[n] = connection["pageInfo"]["endCursor"]
            cursors = more
        return out

    def thread(self, thread_id):
        """One review thread by its node id, in the snapshot's thread shape plus `pr` (its PR number)."""
        node = self.graphql(THREAD, id=thread_id).get("node")
        if not node or node.get("__typename") != "PullRequestReviewThread":
            raise GhError(f"no review thread {thread_id}")
        try:
            return dict(thread_item(node), pr=node["pullRequest"]["number"])
        except (KeyError, TypeError) as error:
            raise GhError(f"unexpected GraphQL answer for thread {thread_id}: missing {error}") from None

    def reply_to_thread(self, thread_id, body):
        """Post `body` as a reply in one review thread, as the gh user. Writes to GitHub. Returns the comment URL."""
        data = self.graphql(REPLY, id=thread_id, body=body)
        try:
            return data["addPullRequestReviewThreadReply"]["comment"]["url"]
        except (KeyError, TypeError):
            raise GhError(f"unexpected GraphQL answer replying to {thread_id}") from None

    def resolve_thread(self, thread_id):
        """Resolve one review thread. Writes to GitHub: only callers that are allowed to resolve use it."""
        data = self.graphql(RESOLVE, id=thread_id)
        try:
            return data["resolveReviewThread"]["thread"]["isResolved"] is True
        except (KeyError, TypeError):
            raise GhError(f"unexpected GraphQL answer resolving {thread_id}") from None
