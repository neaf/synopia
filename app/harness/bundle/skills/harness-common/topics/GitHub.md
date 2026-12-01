# GitHub

Facts about GitHub (`gh`, REST, GraphQL, Actions) that the skills depend on. Vendor docs were read on 2026-11-25: [GraphQL schema](https://docs.github.com/public/fpt/schema.docs.graphql), [GraphQL limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api), [REST pulls](https://docs.github.com/en/rest/pulls/pulls), [REST workflow jobs](https://docs.github.com/en/rest/actions/workflow-jobs), [Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows). Read-only `gh` runs against `cli/cli` checked the snapshot query (`watch.py pr 15111 15157 --repo cli/cli --once`) and the thread listing with its bot or human split (`review_threads.py list --pr 15111 --repo cli/cli`). The mutations (`resolveReviewThread`, `addPullRequestReviewThreadReply`) and `node(id:)` were not run against GitHub.

Adapter: `skills/harness-common/scripts/github.py` (`run`, `Gh`, `GhError`, and the check rules `latest_checks`, `checks`). It is the only code that runs `gh`. `skills/feedback-watch/scripts/watch.py` reads its snapshots; `skills/pr-overview/scripts/overview.py` reads its overview calls.

## gh

| Fact | Source |
|---|---|
| `gh api graphql -f key=value` sends a string variable. `-F key=value` converts `true`, `false`, `null` and integers, and reads the value from a file when it starts with `@`. Every field other than `query` and `operationName` is a GraphQL variable. | `gh api --help`, gh 2.103.3 |
| A failed call exits non-zero with the cause on stderr. Whether a GraphQL error answer always exits non-zero, or can print `errors` with exit 0, is `unverified`. A `NOT_FOUND` error (an unknown PR number) exits 1, prints the partial `data` and `errors` on stdout and `gh: Could not resolve to a PullRequest with the number of <n>.` on stderr. | `unverified`; the `NOT_FOUND` case checked 2026-11-30 against `cli/cli` with gh 2.103.3 |
| `gh repo view --json nameWithOwner` names the repository of the current folder. | `gh repo view --help` |

Code: `github.py` `run` (first stderr line as the error, 60 s timeout, stdin closed), `Gh.graphql` (strings as `-f`, so a value starting with `@` is never read as a file; an `errors` list raises `GhError` either way), `Gh.repo`. Tests: `skills/harness-common/tests/test_github.py` `RunTest`, `RepoAndResolveTest`.

## Pull request snapshot

| Fact | Source |
|---|---|
| `PullRequest.state` is `OPEN`, `CLOSED` or `MERGED`. `headRefOid` is the head commit. | GraphQL schema, `enum PullRequestState`, `type PullRequest` |
| `PullRequest.commits(last: 1)` gives the newest commit; its `statusCheckRollup` is null until a check or status registers. | GraphQL schema, `type Commit` (nullable field) |
| `PullRequest.reviews` is nullable; `reviewThreads` is not. | GraphQL schema, `type PullRequest` |

Code: `github.py` `snapshot_query`, `Gh.pr_snapshot`, `Gh.connection`. A head that changes between page calls raises `GhError`, so the round is skipped. Tests: `test_github.py` `SnapshotTest`.

## Check rollup

| Fact | Source |
|---|---|
| `statusCheckRollup.contexts` items are a union of `CheckRun` and `StatusContext`; `__typename` tells them apart. | GraphQL schema, `union StatusCheckRollupContext` |
| `CheckRun` has `name`, `status`, `conclusion` and `startedAt`. `startedAt` and `conclusion` can be null. Its workflow name is `checkSuite.workflowRun.workflow.name`; `workflowRun` is null for a check run outside Actions. | GraphQL schema, `type CheckRun`, `type CheckSuite` |
| `StatusContext` has `context`, `state` and `createdAt`. | GraphQL schema, `type StatusContext` |
| `CheckRun` statuses: `COMPLETED`, `IN_PROGRESS`, `PENDING`, `QUEUED`, `REQUESTED`, `WAITING`. | GraphQL schema, `enum CheckStatusState` |
| `CheckRun` conclusions: `ACTION_REQUIRED`, `CANCELLED`, `FAILURE`, `NEUTRAL`, `SKIPPED`, `STALE`, `STARTUP_FAILURE`, `SUCCESS`, `TIMED_OUT`. | GraphQL schema, `enum CheckConclusionState` |
| `StatusContext` states: `ERROR`, `EXPECTED`, `FAILURE`, `PENDING`, `SUCCESS`. | GraphQL schema, `enum StatusState` |

| `StatusCheckRollup.state` is GitHub's own summary. It counts superseded runs: a PR whose only non-green items were cancelled runs beside newer green ones read `FAILURE`. | Scripted read-only check, 2026-11-30, on a large private repository (about 130 checks per PR) |

Code: `github.py` `check_item` (one dict shape per kind), `FAILING_CONCLUSIONS`, `FAILING_STATES`, `PENDING_STATES`, `checks` (shared by feedback-watch and pr-overview; `statusCheckRollup.state` is never read). Tests: `skills/feedback-watch/tests/test_watch.py` `ChecksTest`.

### Quirk: reruns stay in the rollup

- Symptom: a rerun workflow leaves the old failed run next to the new one, so the PR reads as failing after a green rerun.
- Cause: the rollup lists every run, not only the latest.
- Workaround: per (workflow, check name), keep only the newest item by `startedAt` (`CheckRun`) or `createdAt` (`StatusContext`).
- Code: `github.py` `latest_checks`, `stamp`. Tests: `test_watch.py` `test_newest_rerun_replaces_an_older_failure`, `test_pending_rerun_hides_an_older_failure_from_the_failing_list`.

### Quirk: cancelled runs

- Symptom: a run cancelled by a workflow's concurrency group shows as `CANCELLED` beside the run that replaced it.
- Cause: concurrency cancels the older run.
- Workaround: a cancelled run loses to any other run of the same check. A check whose only run is cancelled is failing, labelled `<name> (cancelled)`.
- Code: `github.py` `latest_checks`, `checks`. Tests: `test_watch.py` `test_cancelled_run_beside_another_run_is_superseded`, `test_FR_FW_03_a_sole_cancelled_run_is_failing`.

### Quirk: a queued run has no start time

- Symptom: a queued rerun may sort as older than the run it replaces, so the old failure shows instead of `CI running`.
- Cause: `CheckRun.startedAt` is nullable (schema). Whether GitHub sends null or a zero date (`0001-01-01T00:00:00Z`) for a queued run is `unverified`.
- Workaround: a null, empty or zero `startedAt` sorts as the newest.
- Code: `github.py` `stamp`. Test: `test_watch.py` `test_queued_rerun_without_a_start_time_is_the_newest`.

### Quirk: empty or partial rollup right after a push

- Symptom: right after a push the rollup is empty, or holds only the checks that registered first, which reads as done.
- Cause: checks appear a few seconds after the push, one workflow at a time.
- Workaround: an empty rollup counts as pending, unless `--allow-no-checks` is given. Done needs two rounds in a row with the same state, one `--interval` apart.
- Code: `watch.py` `pr_state`, `run_pr`. Tests: `test_watch.py` `test_empty_rollup_is_pending_until_allowed`, `test_FR_FW_04_one_done_round_is_not_enough`.

## Reviews and threads

| Fact | Source |
|---|---|
| `PullRequestReview` has `author` (nullable `Actor`), `state` and `commit`, the commit the review covers. | GraphQL schema, `type PullRequestReview` |
| Review states: `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`, `PENDING`. | GraphQL schema, `enum PullRequestReviewState` |
| `Actor` is an interface; `__typename` is `Bot` for an app account. | GraphQL schema, `type PullRequestReviewComment` |
| `PullRequestReviewThread` has `id`, `isResolved`, `path`, `line` (nullable) and `comments`. The thread has no author or URL of its own; the first comment's author started it. | GraphQL schema |
| A deleted account's `author` is null; GitHub shows it as `ghost`. | Schema (nullable); the name is `unverified` |
| The mutation `resolveReviewThread(input: {threadId})` resolves a thread. | GraphQL schema |
| The mutation `addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId, body})` posts a reply in a thread as the authenticated user and returns the new `comment { url }`. | GraphQL schema; not run against GitHub (`unverified`) |
| `node(id:)` with `... on PullRequestReviewThread` reads one thread by the id the snapshot gives: `isResolved`, `path`, `line`, `pullRequest { number }`, its first comment's `body` and author. | GraphQL schema; not run against GitHub (`unverified`) |

Code: `github.py` `REVIEWS`, `THREADS`, `THREAD`, `actor`, `review_item`, `thread_item`, `Gh.thread`, `Gh.reply_to_thread`, `Gh.resolve_thread`; `watch.py` `REVIEWED_STATES`, `pr_state`; `skills/attack-plan-milestone-execute/scripts/review_threads.py` (replies to and resolves bot threads only). Tests: `test_github.py` `test_one_call_reads_state_head_rollup_reviews_and_threads`, `test_deleted_author_is_ghost_and_not_a_bot`; `test_watch.py` `test_changes_requested_counts_as_reviewed_dismissed_does_not`.

### Quirk: bot logins differ between REST and GraphQL

- Symptom: a reviewer given as `claude[bot]` never counts as having reviewed.
- Cause: REST names a bot `claude[bot]`, GraphQL names it `claude`. Users copy the `[bot]` form into `--reviewer`.
- Workaround: compare logins lowercased, with a trailing `[bot]` stripped.
- Code: `github.py` `normalize_login` (used by `watch.py`). Tests: `test_watch.py` `test_reviewer_match_ignores_the_bot_suffix`, `test_reviewer_match_ignores_case`.

### Quirk: author notes are threads too

- Symptom: a PR reads as having open review threads from people, and a watcher never reaches `ALL DONE`, though no reviewer asked for anything.
- Cause: a PR's author can leave review comments on their own diff as notes for the reviewers. GitHub stores each as a `PullRequestReviewThread` like any other, unresolved until someone resolves it.
- Workaround: a thread whose first comment's author is the PR's `author.login` is an author note. It is not counted as open, is no blocker and is not a human thread. Logins compare lowercased with a trailing `[bot]` stripped, and an unknown author counts every thread. `PullRequest.author` is an `Actor` (schema), read in the snapshot and in the overview list.
- Source: the user, 2026-11-30, on a PR whose two open "threads" were the author's notes. GraphQL schema, `PullRequest.author`.
- Code: `github.py` `is_author_note`, `open_threads`; `watch.py` `pr_state`; `overview.py` `blockers`. Tests: `test_github.py` `test_FR_FW_16_a_thread_the_pr_author_started_is_a_note_not_an_open_thread`, `test_watch.py` `test_FR_FW_16_the_pr_authors_own_threads_are_notes_and_not_counted`, `test_overview.py` `test_FR_PRO_06_the_authors_own_threads_are_notes_not_blockers`.

### Quirk: lists stop at 100

- Symptom: on a PR with more than 100 checks, reviews or threads, the extra ones are not seen, and done can be read early or never.
- Cause: a GraphQL connection takes `first` or `last` between 1 and 100 (GraphQL limits doc).
- Workaround: read `pageInfo { hasNextPage endCursor }` and ask again with `after:` for the connections that have more; the others are left out of the page query.
- Code: `github.py` `PAGE`, `snapshot_query`, `Gh.pr_snapshot`. Test: `test_github.py` `test_every_page_is_read_and_only_unfinished_connections_are_asked_again`.

## Project overview

The calls of pr-overview: one PR list, then details for the open PRs only. Checked 2026-11-30 with read-only `gh api graphql` runs on a large private repository (31 PRs, about 130 checks each) and on `cli/cli`.

| Fact | Source |
|---|---|
| `search(query: "repo:<o>/<r> is:pr label:\"<l>\"", type: ISSUE)` returns `PullRequest` nodes, at most 100 per page, with `pageInfo` for more. | GraphQL schema, `Query.search`; scripted check |
| `PullRequest.mergeQueueEntry` is null outside the merge queue; it has `state` and `position`. | GraphQL schema, `type MergeQueueEntry` |
| `timelineItems(itemTypes: [BASE_REF_CHANGED_EVENT, ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT])` gives retargets (`BaseRefChangedEvent.previousRefName`) and queue entries and exits. `RemovedFromMergeQueueEvent.reason` read `merged` after a merge and `manual` after a manual removal. | GraphQL schema; scripted check (the reason values seen, others `unverified`) |
| A PR merged through a stack retarget can show its current base only: some merged stack bottoms had no `BaseRefChangedEvent` at all. | Scripted check |
| `reviewRequests` lists pending reviewers: `requestedReviewer` is a `User`, `Bot`, `Mannequin` (`login`) or `Team` (`slug`). It still lists them after the PR merged. | GraphQL schema, `union RequestedReviewer`; scripted check |
| `reviewDecision` is `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED` or null when no review is required. | GraphQL schema, `enum PullRequestReviewDecision` |
| `mergeStateStatus` is `BEHIND`, `BLOCKED`, `CLEAN`, `DIRTY` (conflicts), `DRAFT`, `HAS_HOOKS`, `UNKNOWN` or `UNSTABLE`. `UNKNOWN` showed on PRs GitHub had not computed yet. | GraphQL schema, `enum MergeStateStatus`; scripted check |
| `baseRef { compare(headRef: "<head>") { behindBy } }` gives how many base commits the head lacks. `baseRef` is null when the base branch is gone. Not read since 2026-11-30: stacks and the merge queue bring the base in, so the user found "behind its base" never something to act on. | GraphQL schema, `Ref.compare`, `type Comparison`; scripted check |

Code: `github.py` `OVERVIEW_PR`, `SEARCH`, `overview_item`, `Gh.search_prs`, `Gh.prs_by_number`, `Gh.pr_details`, `Gh.detail_chunk`. Tests: `test_github.py` `OverviewTest`.

### Quirk: heavy fields time out

- Symptom: `gh: HTTP 504` (or 502) after about 10 s for a search page of 20 PRs.
- Cause: `mergeStateStatus` and `statusCheckRollup.contexts` are costly on a large repository. The same page without them took 5 s for 40 PRs; 6 PRs with them took 2 to 3 s.
- Workaround: list PRs without them, then ask for them in aliased calls of 6 open PRs; a 502 or 504 halves the chunk and asks again, down to one PR. Merged and closed PRs get no detail call.
- Code: `github.py` `LIST_PAGE`, `DETAIL_CHUNK`, `is_timeout`, `Gh.pr_details`. Test: `test_FR_PRO_04_details_halve_the_chunk_on_a_gateway_timeout_and_read_further_check_pages`.

### Quirk: one missing PR fails the call

- Symptom: an aliased query for 25 PR numbers fails when one number does not exist.
- Cause: the `NOT_FOUND` error makes gh exit 1 (see "gh"), so the runner raises.
- Workaround: on `Could not resolve`, ask again one number per call and report the numbers that still fail.
- Code: `github.py` `Gh.prs_by_number`. Test: `test_FR_PRO_04_an_unknown_number_is_reported_and_the_rest_kept`.

## Pull request order

| Fact | Source |
|---|---|
| REST lists pull requests by `created`, newest first, unless `sort` and `direction` say otherwise. | REST pulls doc, "List pull requests" |
| The search `is:pr label:<label> sort:created-asc` lists the oldest first. | `skills/attack-plan-milestone-execute/SKILL.md` Step 4, `unverified` |

Workaround in use: open a milestone's PRs in number order, so newest-first reads as one sequence. Code: `skills/attack-plan-milestone-execute/SKILL.md` Step 4, `skills/attack-plan-create/references/executable-plan.md` "Split for review in isolation".

## Stacked branches and CI

| Fact | Source |
|---|---|
| A `pull_request` workflow runs on the merge ref `refs/pull/<n>/merge`. | Events doc, `pull_request` |
| `pull_request` workflows do not run while the PR has a merge conflict; `pull_request_target` workflows do. | Events doc |
| `gh stack` is an optional `gh` extension. Without it each PR targets the branch below. | `skills/attack-plan-milestone-execute/SKILL.md` "Context" |

### Quirk: a stack behind the default branch goes red together

- Symptom: every PR of a stack fails at once, in jobs its code does not touch (a change detector firing on files only the default branch changed, a missing task, a tool version mismatch).
- Cause: the branches are behind the default branch. The skill text says CI runs the default branch's workflows against the old branch files. For `pull_request` the docs say the run uses the PR's merge ref; the exact mechanism is `unverified`.
- Workaround: merge the default branch into the bottom of each stack and merge up.
- Code: `skills/attack-plan-milestone-execute/SKILL.md` Step 7, `skills/feedback-watch/SKILL.md` "Reading a failure".

## Job logs and failures

| Fact | Source |
|---|---|
| `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs` returns a redirect to the job's plain-text log. The link expires after one minute. | REST workflow jobs doc |
| A finished job's log can be fetched while the rest of the run is still going. | `skills/feedback-watch/SKILL.md` "Reading a failure", `unverified` |
| `gh run view --log` waits for the whole run. | `skills/feedback-watch/SKILL.md` "Reading a failure", `unverified` |
| A failed check with no failed step and an annotation such as "runner lost communication" is an infrastructure failure. | `skills/feedback-watch/SKILL.md` "Reading a failure", `unverified` |
