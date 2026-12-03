# Claude Code transcripts

How Claude Code writes a session to disk, as Synopia reads it. The format is undocumented. Facts hold for CLI 2.1.325 to 2.1.330 (the SDK 0.3.330 bundles 2.1.330; the installed CLI was 2.1.325 for the terminal and shell-edit runs). Sources: code, tests, and shape-only scans (record kinds, field names, value types and counts, no values) recorded in `.ai-notes/app/README.md` at tag `rearch-base` "Facts settled" (2026-11-23 and 2026-11-24).

Pid files under `~/.claude/sessions/` are in [Claude Code terminals](Claude%20Code%20terminals.md). What the SDK stream says live is in [Agent SDK](Agent%20SDK.md).

## Files

| Path | Holds |
|---|---|
| `~/.claude/projects/<folder>/<sid>.jsonl` | the main conversation, one JSON record per line |
| `~/.claude/projects/<folder>/<sid>/subagents/agent-<aid>.jsonl` | one subagent's conversation |
| `~/.claude/projects/<folder>/<sid>/subagents/agent-<aid>.meta.json` | the subagent's facts: `agentType`, `isFork`, `description`, `toolUseId`, `spawnDepth`, `finished` |
| `~/.claude/plans/<slug>.md` | the plan text the CLI writes before ExitPlanMode asks |

- `<folder>` is the realpath of the session's cwd with every non-alphanumeric character replaced by `-` (`/tmp/x` gives `-private-tmp-x`). Synopia never builds it: it globs `projects/*/<sid>.jsonl` and takes the first match in name order. Code: `transcript.ts` `findTranscript` (also used by `cli-terminals.ts` `end`). Source: SDK spike row 1 (removed from the repo).
- `CLAUDE_CONFIG_DIR` moves the whole tree; the backend's `--claude-dir` follows it.
- Records are single lines, usually under 60 KB; one record can be many MB (images, long tool results). The largest session seen is 55 MB in 4,200 lines (96.9 MB in a later scan). Test: `tail.test.ts` 139-170 parses 50 MB in under 2 s.
- The JSONL appears about 1 s after the SDK's `system/init` for a new session. Code: `transcripts.ts` `poll` looks again each second for a file that doesn't exist yet. Source: live run S1-6.

### Quirk: subagent meta lags or is half-written

- Symptom: `agent-<aid>.jsonl` exists with no `.meta.json`, or the meta fails to parse, or it lacks `finished` (5 of 162 seen).
- Cause: the CLI writes the two files separately and rewrites the meta in place.
- Workaround: the subagent watcher reports each `agent-<id>.jsonl` once and each meta whenever its size and mtime change; a meta that fails to parse is skipped and read again at the next change. A missing `finished` is not an end.
- Code: `tail.ts` `SubagentWatcher`.

### Quirk: plan approval rewrites the file

- Symptom: after an ExitPlanMode approval the JSONL shrinks or changes inode; offsets past the old end read garbage.
- Cause: the CLI rewrites the session file on plan approval.
- Workaround: the tailer resets (reads from 0, rebuilds state) on a shrink, an inode change or a rewrite in place. A same-size file with a new mtime whose first and last 4 KB are unchanged is a bare touch: nothing is read again. A file that grew is an append while the first 4 KB and the 4 KB before the old end are unchanged, else a rewrite. A rewrite in place that changes only the middle is missed.
- Code: `tail.ts` `step`, `sigOf`, `resetState`; `transcript.ts` `reset` (a new `ReadState`). Test: `tail.test.ts` "a bare touch …", "a rewrite in place that grows resets …". Source: live run S3.

### Clear

`/clear` makes a new session id; it doesn't keep the old one.
- The SDK says so: `conversation_reset {new_conversation_id, trigger: 'clear'}`, "Emitted by /clear, plan-mode exit, fresh-session, and onboarding flows. The surface should mount a fresh transcript under new_conversation_id" (`sdk.d.ts` `SDKConversationResetMessage`). `session.ts` rekeys the session on it (`sessions.ts` `rekey`, why `reset`).
- The files (shape scan, 2026-12-03, 8 files): the new id gets its own `<new id>.jsonl`, with one `sessionId` throughout. Its first records are `mode`, `file-history-snapshot` or `attachment` lines, then the `/clear` command's user records (`<command-name>/clear</command-name>`, about record 4 to 8). The old `<old id>.jsonl` and its `<old id>/subagents/` folder stay as they were, and no record of the new file links to them reliably. So the new file has none of the old subagents.
- Workaround: on a reset `Transcripts.rekey` carries the old reading's finished "For review: …" subagents, with their own conversations, into the new reading (`Transcript.carry`), so they stay in To review and can be marked until the session closes (FR-REV-01, 2026-12-03). A daemon restart reads the new id's file alone, so they are gone then.
- Code: `transcripts.ts` `rekey`, `transcript.ts` `carry`. Test: `publisher.test.ts` "review: after a /clear …"; page check `rail`.

## Record types

Every record has `type`. Most carry the common fields `parentUuid`, `isSidechain`, `userType`, `entrypoint` (`cli` for a terminal, `sdk-cli` for an SDK-driven CLI), `cwd`, `sessionId`, `version`, `gitBranch`, `uuid`, `timestamp`.

| `type` (subtype) | Meaning | Read by Synopia |
|---|---|---|
| `user` | your prompt, a slash command, tool results, meta notes | yes |
| `assistant` | one content block of Claude's response | yes |
| `attachment` with `attachment.type: queued_command` | a message or notification that arrived during a turn | yes |
| `system` `turn_duration` | turn end: `durationMs`, `messageCount`, `pendingBackgroundAgentCount`, `isMeta` | yes |
| `system` `stop_hook_summary` | turn end: `hookCount`, `hookInfos[{command, durationMs}]`, `hookErrors`, `preventedContinuation`, `stopReason`, `toolUseID` | yes |
| `permission-mode` | `{permissionMode, sessionId}` | yes |
| `custom-title` | `{customTitle, sessionId}`, your rename (no `uuid`, no `timestamp`); an empty one removes it | yes |
| `agent-name` | `{agentName, sessionId}`, right after a `custom-title` | no |
| `system` `local_command` | a local command's output: `content` (`<local-command-stdout>…`), `commandRun`, `level`, `isMeta` | no |
| `ai-title` | `aiTitle`, Claude's title | yes |
| `pr-link` | `prNumber` | no |
| `mode` | `{mode, sessionId}`, beside each `permission-mode` | no |
| `queue-operation` | `{operation, content, commandUuid, deliveryId, reason}` | no |
| `last-prompt`, `atis-latch`, `file-history-snapshot`, `api-request*`, `tools-used`, `system` `away_summary` | bookkeeping | no, skipped silently |

Code: `claude-jsonl.ts` `classify`. Source: formats audit X17; shape scan 2026-11-24.

## Assistant records: one block per record

- Each assistant record holds exactly one content block (841 of 841 in one session, 5,803 of 5,803 in its 94 subagents), with `apiBlockIndex`.
- The records of one response share `message.id` (1 to 9 records per id). Two records of one id with the same block type are common (two `tool_use`).
- A thinking block arrives as its own record before the text of the same id.
- Live, every `stream_event` `message_start` id equals the assistant records' `message.id` (7 of 7), so the stream preview is keyed by message id and block and cleared when a record of that id and block type lands. Code: `session.ts` `StreamPreview`.
- An API-error turn writes an assistant record with `isApiErrorMessage`, `error` (string), `failedResponseHadNoToolCall`, `streamCutCause`, `truncatedAfterOutput` and a text block.
- Synopia keys the latest response by `message.id` (by the record when it has none) and gathers its tool uses over all its records: a question in one record followed by another tool use in the next still waits, and a running Bash followed by a text block still runs. Code: `transcript.ts` `assistant`, `waiting`. Test: `transcript.test.ts` "a pending ask followed by a later block of its message still waits".

Source: `.ai-notes/app/README.md` at tag `rearch-base` "Facts (branch facts)" Streaming.

## User records and text prefixes

| Text starts with | Meaning |
|---|---|
| `<command-name>` then `<command-args>` | a slash command you typed |
| `<task-notification>` | a background task or subagent ended (see Background work) |
| `Another Claude session sent a message` (an `isMeta` record holding `<agent-message from="<aid>">`, report after `The report follows:`) | a subagent's report |
| `[Request interrupted by user]` | you stopped the turn |
| `[Request interrupted by user for tool use]` | you turned a tool down; Claude carries on |
| `[Tool call interrupted` | a tool result the CLI writes on resume for a question a quit left open |
| `[Image: source: <tmp path>]` (isMeta) | the CLI's own note after a pasted image; skipped |
| `<bash-input>`, `<bash-stdout>`, `<bash-stderr>` | a `!` command and its output; one record can hold several, and text after them (see Bash mode records) |
| any other `<` | system reminders, local command output, hooks; skipped unless it holds an image |

- `isMeta` records are skipped except the report form above.
- A user record whose content is only `tool_result` blocks is not a prompt.
- An AskUserQuestion result reads `The user answered: "<question>"="<pick>" notes: <note>. …`; multi-select picks join with `, `.
- Tool results: Edit and Write carry `toolUseResult.structuredPatch` (hunks with `oldStart`, `oldLines`, `newStart`, `newLines`, `lines`); a Write that creates a file has `type: "create"` and `content` instead.

Code: `claude-jsonl.ts` `bodyOf`, `userOf`. Test: `claude-jsonl.test.ts`. Source: the old reference parser (removed from the repo), live runs S3 and M1-final.

### A /rename's records

A typed `/rename <title>` (sent idle through the SDK; `rename` is in `system/init` `slash_commands` and in `supportedCommands()`) runs locally, with no model call, and the CLI writes, in this order and in three writes:

1. `custom-title` `{type, customTitle, sessionId}`, no `uuid`, no `timestamp`.
2. `agent-name` `{type, agentName, sessionId}`.
3. Together: `queue-operation` enqueue (`content` the typed text) and dequeue; a `user` record with `isMeta: true` and `<local-command-caveat>…`; the command's `user` record, `<command-name>/rename</command-name>`, `<command-message>rename</command-message>`, `<command-args><title></command-args>`, its `parentUuid` the caveat's; a `system` `local_command` record, `parentUuid` the command's. The command's `timestamp` is a few ms earlier than the caveat's.

The SDK gives a `result` `success` for it. A second `/rename` later in the session writes the same sequence again. Source: one scripted check, 2026-11-30 (SDK 0.3.330, a throwaway `CLAUDE_CONFIG_DIR`, two `/rename` in a row, the file polled every ms; shapes only).

#### Quirk: the Retitled line above its /rename

- Symptom: after `/rename`, the "Retitled “…” by you" line sat above the `/rename` band that caused it.
- Cause: the title record comes before the command's records, and the title item was put when it was read.
- Workaround: `transcript.ts` holds the title item of a `custom-title` until a later record decides: the `/rename` command's record puts it right after the command; any other prompt, reply or turn end puts it before itself; it waits through the CLI's meta and system user records and up to three bookkeeping records (`HOLD_TITLE_FOR`: the `agent-name` and two `queue-operation`), across reads, since the three writes can land in separate reads. The header takes the new title at once. A `custom-title` that is the file's last meaningful record gets its line with the next record.
- Code: `transcript.ts` `retitle`, `releaseTitle`, `reduce`, `user`. Test: `transcript.test.ts` "a /rename's Retitled line comes after the command", "a rename with no /rename after it"; page check `titles`.

### Quirk: a subagent's edits have no structuredPatch

- Symptom: in a subagent's transcript, Edit and Write steps had no `+N −M` and no Files changed block, though the files changed.
- Cause: in an SDK-driven session (`entrypoint: "sdk-ts"`), a subagent's successful Edit or Write result record has no `toolUseResult` at all; it carries `permissionDecision` and `serverClassifierContext` instead. Only an error result has one, a string. The main conversation's records of the same session have the full `{filePath, oldString, newString, originalFile, structuredPatch, userModified, replaceAll, contentNotInModelContext?}` (Edit) and `{type, filePath, content, structuredPatch, originalFile, userModified}` (Write). Same cause as the subagent shells' missing task id below. Seen in two subagents of one live session (2026-11-25, 20 Edits and 2 Writes, keys only).
- Workaround: a result with no patch takes the change from its `tool_use` input. An Edit is `old_string` against `new_string`, their common first and last lines as context, with no line numbers, because the place in the file isn't in the record. `replace_all` shows the one replacement. A Write is its `content` as added lines from line 1, never marked new, because whether it made or replaced the file isn't recorded. An error result gets no patch.
- Code: `claude-jsonl.ts` `inputEditOf`, `transcript.ts` `inputEdits`; the page leaves the number column empty for an `unnumbered` patch (`transcript.js` `diffHTML`). Test: `claude-jsonl.test.ts` "inputEditOf", `transcript.test.ts` "a subagent's edit with no toolUseResult", page check `files`.

### Images and image tags

- Image blocks in tool results are `{type: 'image', source: {type: 'base64', media_type, data}}`. All 725 seen came from Read; no MCP image result appears in any transcript seen, and the code reads one like a Read image.
- A Read of an image repeats the bytes in `toolUseResult.file` `{base64, type, originalSize, dimensions}` (614 of 614). Synopia reads only the block. Test: `images.test.ts` 112-114.
- A pasted image: one text block holding `[Image #N]` tags, then the image blocks in tag order, never interleaved. The counter spans the session (#3, #4, then #5 in the next prompt). Records carry `imagePasteIds`. A Synopia-sent message gets the same shape and the CLI adds `imagePasteIds` with its own counter. Whether the CLI renumbers after a removal is `unverified`.
- Image size comes from the header bytes: PNG IHDR; GIF `GIF89a` width and height little-endian at 6-9; WebP VP8 start code `9d 01 2a`, VP8L signature `0x2f` with 14-bit width-1 and height-1, VP8X 24-bit width-1 and height-1; JPEG SOF gives height before width, APP segments are skipped (scan the first 64 KB). Test: `images.test.ts` 34-56. Code: `transcript.ts` `imageSize`.

#### Quirk: mislabelled image type

- Symptom: a thumbnail has no size or the wrong shape.
- Cause: a record can label JPEG bytes `image/png`; browsers go by the bytes.
- Workaround: `imageSize` tries the declared type first, then the other served types.
- Code: `transcript.ts` `imageSize`.

## Messages sent during a turn

- A message sent while a turn runs lands as an `attachment` record, `attachment.type: queued_command`, text in `attachment.prompt`, `commandMode: 'prompt'`, with its own uuid. There is no user record for it.
- `prompt` is a string, or an array of text and image blocks (a message with a pasted image). Test: `images.test.ts` 122-137.
- Task notifications and subagent hand-backs queued during a turn use the same record with another `commandMode`.
- Other fields seen: `delivery_id`, `humanTurn`, `imagePasteIds`, `isMeta`, `origin`, `runId`, `source_uuid`, `usage`, `toolsUsedDelta`.
- A `shouldQuery: false` message (bash mode) is written as a `queue-operation` record, then a plain `user` record with string content and `queueTranscriptOnly`, `promptId`, `promptSource`, `turnAttributionKey`, `permissionMode`; the ones held together go in one record (see Bash mode records).

Code: `claude-jsonl.ts` `classify` (attachment), `session.ts` `settleOutbox`. Source: live runs S3 and `bang`.

## Bash mode records

Since 2026-11-27 (R5.13) Synopia shares a `!` command as one message that starts a turn, `<bash-input>CMD</bash-input>\n<bash-stdout>OUT</bash-stdout><bash-stderr>ERR</bash-stderr>` with `client_composed: true` (docs/Agent SDK.md, "A `!` command's end as a turn"). Idle, the CLI writes it as a plain prompt `user` record, the content as sent, the message's uuid as the record's, no `queueTranscriptOnly`. During a turn it is one `queued_command` attachment whose `prompt` is the whole text, with `source_uuid` the message's uuid. `claude-jsonl.ts` `bodyOf` tells the two idle kinds apart by `queueTranscriptOnly` (`context`). Since 2026-12-01 a command you typed into goes as `shouldQuery: false` context with one line for its output, `<bash-stdout>The user ran \`CMD\` interactively for 4h 0m; it has ended.</bash-stdout><bash-stderr></bash-stderr>` (docs/Agent SDK.md, "A `!` command you typed into"): the idle record below, with that text; `bang.ts` `parseBashOutput` reads it back as `typed`, and the row shows no output. Before that, and still for context an interrupt cancelled, Synopia sent `shouldQuery: false` messages: two, `<bash-input>CMD</bash-input>`, then `<bash-stdout>OUT</bash-stdout><bash-stderr>ERR</bash-stderr>`, which the CLI does not write as two records:

- Idle: one `user` record with string content, the two texts joined with one `\n`: `<bash-input>CMD</bash-input>\n<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>`. Fields: `queueTranscriptOnly: true`, `mergedSendUuids` (one uuid for the two sends; not the record's own), `promptSource: 'sdk'`, `promptId`, `permissionMode`, `turnAttributionKey`. Before it: `queue-operation` enqueue, then one dequeue per send. It is written when the command is shared, at its own time, not with the next prompt (2 of 2, a live SDK-driven session, 2026-11-25).
- During a turn: two `attachment` records, `attachment.type: queued_command`, `commandMode: 'prompt'`, string `prompt` (the input, then the output), with `source_uuid`, `delivery_id`, `timestamp` (the enqueue time), and `rendered`, `renderedRole` on the record. They are written when the turn takes them in, after the tool result that was running; `queue-operation` `remove` records (`commandUuid`, `deliveryId`, `reason`) sit between them (2 of 2, same session).
- Whether the record's `uuid` is the first send's uuid is `unverified`; Synopia also matches by command and time. Whether the CLI ever joins held context into the next prompt's record is `unverified` (not seen); Synopia reads that shape too.

### Quirk: a `!` row stuck at the end of the log

- Symptom: after a `!` command, its row stays below later messages, just above the live line.
- Cause: the parser took a `<bash-input>` record only when it held nothing else, so the joined record made no item. The run Synopia showed was never matched and stayed as the pending row at the end. During a turn, the two `queued_command` records starting with `<` were skipped the same way.
- Workaround: `bang.ts` `splitBash` reads every leading command with its output and keeps the text after them. `transcript.ts` makes one bang item per command, in place: the record's uuid goes to its only command, or to the prompt after them (the commands get `<uuid>:bang<n>`), and that prompt keeps only its own text. `claude-jsonl.ts` `classify` keeps `queued_command` records whose prompt starts with `<bash-input>` or `<bash-stdout>`; they make one bang item and no queued prompt. The scripted SDK writes both shapes.
- Code: `bang.ts` `splitBash`, `claude-jsonl.ts` `bodyOf` and `classify`, `transcript.ts` `user`, `session.ts` `settleBang`, `dev/scripted-sdk.ts` `flushHeld`. Test: `bang.test.ts` "splitBash", "in one record", "two commands in a row", "two queued_command attachments", "the one record the CLI joins it into"; `scripted-sdk.test.ts`; page check `bang.mjs`.

## Turn ends

A turn opens with a prompt you typed (user record, slash command or `queued_command`) and closes with `turn_duration`, `stop_hook_summary`, an interrupt marker or the result of a permission request nobody answered (below). For a session Synopia's own process drives, the SDK's `result` closes it too.

| Writer | Writes at a normal turn end |
|---|---|
| interactive CLI (`entrypoint: cli`) | `stop_hook_summary`, then `turn_duration` (1,464 of 1,466) |
| SDK-driven CLI (`entrypoint: sdk-ts`; `sdk-cli` in older files) | nothing, unless a Stop hook ran: then `stop_hook_summary` with `hookCount` 1 or more, before the SDK's `result`. `turn_duration` hardly ever (2 of 19 in older files, 0 in run TE-1) |
| either, interrupted or `error_max_turns` | neither |
| interactive CLI, API-error turn | `turn_duration` only (5 of 5) |

- An interrupt marker is followed by neither record in 28 of 32 cases; the marker itself closes the turn.
- Live run TE-1, 2026-11-27 (SDK 0.3.330, CLI 2.1.330; haiku; scratch folder `/tmp/synopia-turnend/` with a throwaway `CLAUDE_CONFIG_DIR`, script outside the repo; shapes only). With no Stop hook, a text-only turn, a turn with a foreground Bash, a turn that started a background shell, the turn of that shell's notification and a turn that took in a queued message each wrote, after the prompt, only attachments, the `assistant` records, a `tool_result` and the untimed `last-prompt`, `cost-state` and `ai-title` records: no `system` record at all. With `settings: {hooks: {Stop: [...]}}` (one command hook), each turn wrote one main-thread `stop_hook_summary` (`hookCount: 1`, `hookInfos`, `hookErrors`, `failedHookErrorIndexes`, `hookAdditionalContext`, `preventedContinuation`, `stopReason`, `hasOutput`, `level`, `toolUseID`) after the reply and before `result`. A background task's notification runs as a turn of its own: `queue-operation` enqueue and dequeue, then a `user` record. The SDK's order for every turn: `session_state_changed: running`, `system/init`, `system/status`, the replies, `result`, `session_state_changed: idle`, also with the background shell still running.

### Quirk: SDK-driven turns have no turn end

- Symptom: "Worked for" missing on sessions Synopia drives, or shown only once your next prompt lands, above it; the transcript's turn stays open, so with no process of Synopia's the session reads Thinking for up to `QUIET_MS`.
- Cause: the SDK-driven CLI writes no turn-end record unless a Stop hook ran (run TE-1). Before 2026-11-27 the scripted SDK wrote a `stop_hook_summary` at every turn's end, which hid it from the page checks.
- Since 2026-11-30 Synopia's own processes have a Stop hook (docs/Agent SDK.md, "Scheduled tasks"), so their normal turn ends write a `stop_hook_summary` (run CR-1); interrupted turns and other apps' SDK sessions still write none, so the workaround stays.
- Workaround: for Synopia's own process the SDK's `result` is the turn's end: `session.ts` passes it to `Transcripts.sdkResult` (the file read first), and `Transcript.sdkResult` closes the turn and gives your latest prompt of the turn its time, from the turn's start to the result, when Claude wrote in it. A main-thread `stop_hook_summary` does the same from its own time; a later `turn_duration` wins. A message the turn took in carries the whole turn's time; one taken in after the end begins the next turn. A reset or a restart rebuilds the transcript from the file without the results; the page then counts from your prompt to the turn's last item.
- Code: `transcript.ts` `turnEnd`, `sdkResult`, `closeTurn`; `transcripts.ts` `sdkResult`; `session.ts` `onMessage`. Test: `transcript.test.ts` "turn end: an SDK-driven turn writes none …", "turn end: a message the turn took in …", "turn end: with a Stop hook …", "worked for: an SDK-driven turn ends with stop_hook_summary only …"; `scripted-sdk.test.ts` "a turn a `!` command woke writes no turn end …"; page check `bang.mjs` "the turn ends with "Worked for" after Claude's reply".

### Quirk: a failed turn read from the file alone looks running

- Symptom: a session another process drives through the SDK reads working after its turn failed or was interrupted.
- Cause: such turns write no turn-end record.
- Workaround: a turn running by the transcript alone ends after `QUIET_MS` (30 min) without a change; the publisher flushes every session each 60 s to notice. Once the pid files show no process has the session open (none of Synopia's, no live pid file of any kind, see [Claude Code terminals](Claude%20Code%20terminals.md#pid-files)), the transcript's process counts as ended as of its last record, at once: a tool with no result, the open turn and its subagents read ended.
- Code: `status.ts` `QUIET_MS`, `publisher.ts` `RECHECK_MS`; `session.ts` `feedRunning`, `unheld`; `cli-terminals.ts` `free`. Test: `sessions.test.ts` "no process holds it: …", "a terminal that holds the session mid-turn …".

### Quirk: a permission request nobody answered

- Symptom: after Synopia restarts, a session it drove reads working, for 30 min or for ever.
- Cause: when the process that answers permission requests goes away mid-request (Synopia quit while a card waited), the CLI writes an error `tool_result` for the tool and then nothing: no turn end, no interrupt marker. The user record carries, beside the usual fields, `toolDenialUnanswered` (a string, `stream-closed` seen), `toolDenialKind` (`permission-rule` seen), `permissionDecision` (`{decision: 'reject', source, reasonType, ruleSource, reasonCode}`) and a string `toolUseResult`; the result's text starts with `Tool permission request failed: AbortError`. Other denials have `toolDenialKind` (`user-rejected`, `automode-blocked`, `cancelled`, `permission-rule`) without `toolDenialUnanswered`. Shape-only scan 2026-11-27: 1 such record among the denials.
- Workaround: an error result with a non-empty `toolDenialUnanswered`, or whose text starts with `Tool permission request failed:`, closes the turn like an interrupt marker; an assistant record after it opens it again.
- Code: `claude-jsonl.ts` `unansweredOf` (`UserRecord.unanswered`); `transcript.ts` `user`. Test: `claude-jsonl.test.ts` "a permission request nobody answered …", `transcript.test.ts` "turn: a permission request nobody answered …".

## A scheduled task's turn

When a scheduled task fires (CronCreate, ScheduleWakeup, `/loop`; docs/Agent SDK.md, "Scheduled tasks"), its prompt starts a turn that nobody typed. Live run CR-1 (2026-11-30, SDK 0.3.330, CLI 2.1.330, `app/backend/perf/crons.mjs`, shapes only), 3 of 3 fires:

- A `queue-operation` enqueue whose `content` is the prompt, then one `user` record: string content, the task's prompt as scheduled; `isMeta: true`, `promptSource: 'system'`, `turnOrigin: 'scheduled'`, `wakeupSource`, `queueSkipAttachments`, `queueSkipSlashCommands`, `promptId`, `permissionMode`, `turnPosition`. Your own prompts in the same session had `promptSource: 'sdk'`, `turnOrigin: 'sdk'` and no `isMeta`.
- The CronCreate `tool_result` record's `toolUseResult` has `durable, humanSchedule, id, maxAgeMs, nextFireAt, recurring`. Synopia doesn't read it: the Stop hook's list is the source.

### Quirk: the fired prompt is an isMeta record

- Symptom: a fired task's turn showed Claude's reply with no prompt above it, as if Claude spoke unasked.
- Cause: the CLI writes the fired prompt as an `isMeta` user record, and Synopia skips `isMeta` records but a subagent's report.
- Workaround: `turnOrigin: 'scheduled'` with a text comes first: its own body (`scheduled`) and its own item (`k: 'sched'`), which opens the turn as your prompt does (its "Worked for" counts from it) and shows as the task's line, not your band. Any other `isMeta` record is still skipped.
- Code: `claude-jsonl.ts` `bodyOf`; `transcript.ts` `user`; the page's `transcript.js` `itemsHTML`. Test: `transcript.test.ts` "turn: a scheduled task's fired prompt is its own item …"; page check `schedule`.

## Retried requests

When the CLI retries a request it writes a `system` record with `subtype: 'api_error'` (`level: 'error'`, `source: 'request_retry'`), one per attempt, just before the SDK's `system/api_retry` message. Shape, seen in the user's transcripts (`entrypoint` `sdk-ts` and `sdk-cli`) and in live run AR-1 (docs/Agent SDK.md): `retryAttempt`, `maxRetries`, `retryInMs`, and `error` with `message` and `formatted` (two different strings), `status` (absent without an HTTP response), `connection`, `isNetworkDown`, `rateLimits`, `noResponse`, and `isCloudCredentialError` for a credential error. `formatted`, else `message`, is the sentence the CLI shows ("The security token included in the request is expired"). A later user, assistant, turn-end or queued record in the main thread means the retry is over.

Code: `claude-jsonl.ts` `classify` (`api-error`), `transcript.ts` `apiError`, `transcripts.ts` `running`. Test: `claude-jsonl.test.ts`, `scripted-sdk.test.ts`.

## Interrupts

- An Esc interrupt during tools writes an error `tool_result` for each cut-short tool, then the user record `[Request interrupted by user` (or `… for tool use]`).
- `[Request interrupted by user for tool use]` means a tool was turned down; Claude carries on after it.
- Synopia reads the first marker as a stop (item `interrupted`) and the second as a turned-down tool (item `turnedDown`). Either closes the turn until Claude writes again; the error results just before the marker read as stopped. A turned-down marker isn't a prompt: the turn's time still counts from yours.
- Code: `claude-jsonl.ts` `CUT_SHORT`, `bodyOf`; `transcript.ts` `user`. Test: `transcript.test.ts` "a turned-down tool is not a stop …", `transcripts.test.ts` "turns".

## Error results

Some error results come wrapped in a tag: `is_error: true` and the whole `content` is `<tool_use_error>…</tool_use_error>` (a failed Edit's "File has not been read yet. Read it first before writing to it.", a hook or rule block below). The tag is the CLI's, not Claude's text, so a step shows only the sentence inside (2026-11-27). A result with text around the tag, or a result that isn't an error, is shown as written.

- Code: `claude-jsonl.ts` `ERROR_TAG`, `toolResultOf`. Test: `claude-jsonl.test.ts` "an error result wrapped in <tool_use_error> …".

## Denied tool calls

A tool call a permission check said no to never runs. The CLI writes its `tool_result` with `is_error: true` and a string `content`, in a `user` record that also carries `toolDenialKind` and, for most, `permissionDecision`. `toolUseResult` is the string `"Error: "` plus the content.

| `toolDenialKind` | Who said no | `content` starts with |
|---|---|---|
| `automode-blocked` | auto mode's classifier; `permissionDecision` is `{decision: "reject", source: "config", reasonType: "classifier", reasonCode: "classifier:auto-mode", classifierCategory}` | `Permission for this action was denied by the Claude Code auto mode classifier` |
| `user-rejected` | you, at the terminal's permission prompt; a `[Request interrupted by user for tool use]` record follows | `The user doesn't want to proceed with this tool use` |
| `permission-rule` | a PreToolUse hook or a rule | `<tool_use_error>PreToolUse` |

- Allowed calls carry `permissionDecision` with `decision: "accept"` and no `toolDenialKind`.
- Synopia reads `automode-blocked` (or the content prefix alone) and `user-rejected` as the tool state `denied`, with `denied: "auto"` or `"you"`. The row reads "Blocked by auto mode" or "Denied", not "Failed". A hook or rule block stays failed: Claude reads its reason and carries on.
- A denied step only reads "Blocked by auto mode" or "Denied" on its line; it no longer makes the session need you (R8.2, 2026-11-27: needs you comes only from the SDK's own signal; until then "Needs you, blocked" followed a denied step no later step redid, in the main turn or an ended subagent). The auto-mode text is the same in a subagent's file, with `toolDenialKind: automode-blocked`.
- Code: `claude-jsonl.ts` `Denial`, `toolResultOf`; `transcript.ts` `refreshTool`. Test: `claude-jsonl.test.ts` "a call auto mode blocked …", `transcript.test.ts` "a step auto mode blocked …", `subagent-status.test.ts` "a subagent ended after a step auto mode blocked …", page check `states` (a8a8). Source: shape scan of local transcripts 2026-11-25 (13 auto-mode blocks, 10 terminal denials, 52 hook or rule blocks).

## Background work

| Kind | Where its task id comes from |
|---|---|
| Bash with `run_in_background` | `toolUseResult.backgroundTaskId` |
| foreground Bash moved to background (Ctrl+B, a timeout, a message during it) | `toolUseResult.backgroundTaskId` too (17 seen), some with `backgroundedToDeliverMessage` |
| Monitor | `toolUseResult.taskId` |
| Agent launched async | `toolUseResult.status: 'async_launched'` and `agentId`; the launch result is not the end |
| TaskStop | `{task_id, task_type, command, message}` |

- Explore agents launch async even without `run_in_background`.
- A task ends with a `<task-notification>` holding `<task-id>`, `<tool-use-id>`, `<status>` (`completed`, `failed`, `killed` for a stopped shell) and `<summary>`.
- A subagent woken again after its first end notifies with `<task-id>` only, or with the tool use id of what woke it; the code maps the agent id back to its own Agent tool use. See "A subagent waiting on its own background work".
- A monitor's event notification has no `<tool-use-id>` and does not end the monitor.
- A foreground subagent's shells are stopped by the CLI when that subagent ends.
- The CLI writes a stop notification to the JSONL only when a turn runs; see [Agent SDK](Agent%20SDK.md#task-notifications).

Code: `claude-jsonl.ts` `userOf` (`toolUseResult`), `taskNotes`; `transcript.ts` `note`. Source: live run S4, shape scan 2026-11-24.

### Background output

A shell's or monitor's view (R7.2) shows what it printed. Where that is:

| Kind | Source | Shape |
|---|---|---|
| shell (any of the three Bash kinds above) | its output file, named in its `tool_result` text: `… Output is being written to: <path> …` (the sentence before it differs: "Command running in background with ID: …", "Command was moved to the background (ID: …) …", "Command was manually backgrounded by user …", "Command did not complete within its 600s timeout …") and again as `<output-file>` in its end notification | `<tmpdir>/claude-<uid>/<project slug>/<session id>/tasks/<task id>.output`, plain bytes the command wrote, escape sequences included. Synopia never builds the path: it takes the one named. |
| monitor | its event notifications: `<task-notification>` with `<task-id>`, `<summary>Monitor event: "<description>"</summary>` and `<event>` (one or more output lines), no `<tool-use-id>`; the end notification can carry a last `<event>` | a user record whose content is that text; a subagent's monitor can be notified in its own file or the main one |

- The files sit in the system's temporary folder, which macOS clears: in a shape scan (2026-11-25) 52 of 79 named shell files were gone. A gone file reads "Its output file is gone".
- A monitor's `Monitor started (task …)` result names no file.
- The SDK typings also declare a `get_task_output` control request (the last 8 KiB only), but `Query` has no method for it, so Synopia doesn't use it; `task_notification.output_file` was empty for a shell in live runs.

Code: `claude-jsonl.ts` `OUTPUT_FILE`, `taskNotes` (`event`, `outputFile`); `transcript.ts` `outputOf`; `task-output.ts` (the byte windows). Test: `claude-jsonl.test.ts` "background output", `task-output.test.ts`, `publisher.test.ts` "a shell's and a monitor's view". Source: shape scan 2026-11-25 (key and tag names only).

### Quirk: a background shell starts at its result

- Symptom: a background shell's or monitor's time is longer than it ran: a 30 s loop read "Finished, 1m" (2026-11-26).
- Cause: the `tool_use` record is written when Claude calls the tool, before a permission card or check lets it run. The `tool_result` ("Command running in background with ID: …", "Monitor started (task …)") comes when it starts. In a scan of 178 `run_in_background` Bash calls (2026-11-26, times only), the result came a median 1.2 s after the call, 4.9 s at the 90th percentile, and up to 47 s (7 over 10 s). Its end notification's time matched the output file's last write (100 of 100 taken in by a running turn, 34 of 34 between turns, within 6 s).
- Workaround: a shell or monitor started in the background takes its start from its result record's time when that is later. A foreground Bash moved to the background keeps its call's time: it ran from there.
- Code: `transcript.ts` `user` (the results loop). Test: `transcript.test.ts` "a shell or monitor started in the background runs from its result".

### Quirk: subagent shells have no task id in SDK sessions

- Symptom: a subagent's shell in a Synopia-driven session has no id to stop it by.
- Cause: an SDK-driven CLI writes no `toolUseResult` in a subagent's records (scratch runs 1 to 3). A terminal session's subagents have none either (shape scan 2026-11-26).
- 2026-11-26: the result text names the task id (see "A subagent waiting on its own background work"); `task_started` still gives it first in a Synopia-driven session.
- Workaround: the id comes from the SDK's `system/task_started` (`task_id`, `tool_use_id`, `task_type: local_bash`, `owned_by_subagent`, `is_backgrounded`), kept over a rewrite. A foreground Bash gets `task_started` about 2 s after it starts; a foreground Agent at once.
- Code: `session.ts` `onMessage` (`task_started`), `transcript.ts` `taskStarted`, `refreshTool` (`fg`).

### A subagent waiting on its own background work

Seen 2026-11-26 in a live terminal session (CLI 2.1.33x; shape scan of keys, tags and the CLI's fixed sentences, no content), and in two older sessions of the same folder.

- A background subagent (`requestShape: 'background'` in its meta) that ends its turn while shells or monitors it started still run is not over. Its meta gets `finished: true` anyway, and the main file gets a `<task-notification>` with `<status>completed</status>` and `<summary>Agent "<description>" is waiting on its own background work</summary>`, plus `<task-id>` (the agent id), `<output-file>`, `<note>` (a fixed sentence: it may wake on its own and notify again under the same task id), `<result>` (its last message, not its report) and `<usage>`. A real end has the summary `Agent "<description>" finished` (or `was stopped by Claude`, status `killed`); every agent notification carries `<note>`, so only the summary tells them apart.
- Each later turn of it notifies again. The `<tool-use-id>` is then the tool use that woke it (a SendMessage to it), or missing; the task id is the agent id. Seen: 3 waiting notifications in a row while its shell ran for over an hour, and 6 in another session.
- Its shells and monitors: a Bash `run_in_background` and a Monitor `tool_use` in its file, whose result has no `toolUseResult` (in a terminal session too, not only SDK ones). The task id is in the result text: `Command running in background with ID: <id>. Output is being written to: <path>`, `Monitor started (task <id>, …`. Each ends with a `<task-notification>` (`<task-id>`, `<tool-use-id>`, `<status>`, `<summary>`) in a `queued_command` attachment in the subagent's own file (5 of 5 ended shells seen), which wakes it. A monitor's events can land in either file.
- The output file says nothing about the end: a command that redirects its output leaves it at 0 bytes for its whole run.

Rules Synopia uses:

- A subagent whose latest notification says "waiting" runs (`waiting: true` while it is idle). Until 2026-12-01 so did a background one whose meta says `finished` while a shell or monitor of its own had no end yet (the notification lags); now a finished meta with no notification at all is over (see "A subagent that ended without a word"), and the "waiting" notification that follows within moments makes it run again. Woken (records in its file after that notification) it runs as usual. It is over at a later notification that isn't "waiting", or when the process ends (then stopped). The "waiting" `<result>` is not its report.
- A subagent's shell or monitor has ended when a notification with its tool use id lands in either file, or the SDK's `task_notification` says so; its task id comes from its result text. With none, it runs while its subagent runs. When the subagent is over: stopped ("Ended with its subagent") after a foreground subagent, a stopped or failed one, or the process's end; after a background subagent's "finished" it had ended ("Ended before its subagent finished", status `completed`), because the CLI says "waiting" while any of its own work runs.

Code: `claude-jsonl.ts` `taskNotes` (`waiting`), `toolResultOf` (`taskId`); `transcript.ts` `note`, `agentRunning`, `idleWaiting`, `ownRunning`, `subBackground`. Test: `claude-jsonl.test.ts` "a subagent waiting on its own background work", `transcript.test.ts` "a subagent waiting on its own background work …" (three), page check `rail` (the waiting part).

### A subagent left with work the CLI still lists

Seen 2026-12-01 in a live session (described here in invented terms): a background subagent sent its report through SubagentHandback, which succeeded. It had started four background shells and two monitors about 25 minutes before. After that every turn of it ended "is waiting on its own background work": the main file got 63 such notifications over many hours, each one waking the subagent to say it had nothing left to do. The session's process tree held no process for any of those tasks, but the CLI's task bookkeeping still listed them as unfinished, so it kept waking.

- The handback in the subagent's file: an assistant `tool_use` named `SubagentHandback` (`input.message`, its report), then its `tool_result`; an error result (`is_error: true`) means it didn't go. The report also lands in the main file as a user record `Another Claude session sent a message.` with `<agent-message from="<agent id>">` (Synopia's report item).
- The repeats carry the agent id as `<task-id>` and no `<tool-use-id>`; each is a notification-only user record between turns, followed by Claude's short text reply in the main thread and a turn end.
- A background shell or monitor runs as a child of the session's Claude Code: `/bin/zsh -c source <snapshot> … && eval '<command>' < /dev/null && pwd -P >| <tmp>/claude-<hex>-cwd`, the command's own `'` written as `'"'"'`; `ps -ww` shows a tab or newline in it as `\011`, `\012`. It starts at the tool's result, within a second (scripted check 2026-12-01, keys and the CLI's fixed text only). A WebSocket monitor (`Monitor` with `ws`) has no command and no process of its own.

Rules Synopia uses:

- Left over: a background subagent that handed its report back (a SubagentHandback result that isn't an error, else its report message in the main file), that has called no tool and wasn't resumed since, whose latest notification says "waiting", and that has shells or monitors of its own with no end.
- `leftovers.ts` looks every 15 s while one exists: one `ps -wwx -o pid=,ppid=,lstart=,command=`, the session's Claude Code's tree (`reap.ts` `treeOf`). A task's process is a member whose command holds the task's (quotes, backslashes and runs of white space taken out, `\ooo` read as the byte), the one started within 10 s of the task's start first; a command match at another time counts too, so a doubt keeps it running.
- A task that can't be matched (no command; no process known for the session; `ps` failed) ends only when the report went back 30 minutes ago and nothing happened since (no tool call, no monitor event in either file). 30 minutes is the Monitor tool's longest deadline: no monitor still runs on its own deadline then.
- With none of its tasks running it is done (not stopped), and its tasks read `ended` with `leftover: true`, their end the report's time (their own end is unknown). `stopTask` still takes them: the stop is what closes the CLI's bookkeeping. A found process, a tool call, a resume or a real end notification undoes it.
- Its repeated "waiting" notifications are one quiet item per subagent (`waitnote:<agent id>`, at the first, with `n` and the latest time `last`). A text-only reply in a turn that a repeat opened between turns is `folded` into it; a tool use in that turn unfolds the turn's text.

Code: `transcript.ts` `handedBack`, `leftoverOf`, `leftovers`, `setLeftover`, `subBackground`, `note` (the `waitnote` item), `unfold`; `leftovers.ts`; `macos.ts` `procCommands`. Test: `transcript.test.ts` "a subagent left with work the CLI still lists …" (two), `leftovers.test.ts`, page check `rail` (the 2026-12-01 part).

### A subagent that ended without a word

Seen 2026-12-01 in a live session (invented terms here): a background subagent's own file ends on a user `tool_result`, then a `hook_cancelled` attachment and a `total_tokens_reminder` attachment, and no assistant record after them. Its meta has `finished: true`. The main file has no notification for it at all, and the session's process is alive. Synopia showed it Thinking for ever.

- Rule: a subagent whose meta says `finished: true` and that has no notification of any kind (not even "waiting") is over, whatever its last record, its process alive or not. A resume and a "waiting" wait both follow a notification, so neither is lost. With no report it has `noReport: true`: "ended without a report" on its panel card and Past line, the still mark of an ended subagent. Its Agent step in the main transcript reads done.

Code: `transcript.ts` `agentRunning`, `getAgent` (`noReport`), `refreshTool` (the Agent step). Test: `transcript.test.ts` "a subagent whose meta says finished with no notification …", page check `rail`.

### A step with no result

Seen 2026-12-01 in the same session (invented terms here): a subagent's Bash `tool_use` (a test run, during a memory crisis in which other runs were killed) never got a `tool_result`; the next record is an assistant text 40 minutes later, then nothing. Its meta says finished; no process for the command exists. Synopia showed the step "Running, Output shows when it finishes".

- Rule: a tool use with no result reads `stopped` once a later assistant message of the same thread follows it (parallel tool uses share one message id, one block per record), or once its subagent is over by the main conversation's rule (`setOver`). A result that comes after all wins.

Code: `transcript.ts` `assistant` (`passed`), `setOver`, `refreshTool`, `takeChanges` (syncs each subagent). Test: `transcript.test.ts` "a subagent whose meta says finished with no notification …".

### A subagent resumed by SendMessage

Seen 2026-11-26 in a live terminal session (shape scan of keys, record types and order, no content): the main agent sent SendMessage to two background subagents that had ended, one stopped and one finished, three times in all.

- The SendMessage's `tool_result` record has `toolUseResult: {success: true, message: "Resuming agent …", resumedAgentId, revivedAgentId, pin: {id, name, ref}}`; both ids are the agent id. Its content is one text block. It lands when the subagent starts its new run, which can be a minute or more after the `tool_use`.
- The message reaches the subagent's own file as a user record with string content, `isMeta: true` and `origin: {kind: "coordinator"}`, a few ms before that result. Synopia skips it like any meta record, so a subagent's view has no "you" item where a run starts.
- The meta keeps `finished: true` through the resume and the new run (one meta had no `finished` at all). The flag can't tell a resumed subagent from an ended one.
- The new run ends with a `<task-notification>` as the first did: `<task-id>` the agent id, `<tool-use-id>` the SendMessage's, status `completed` with `Agent "<description>" finished`, or `killed` when it is stopped.
- A run's last record in the subagent's file comes 4 to 30 ms before its end notification in the main file (7 ends seen).
- A stopped subagent's step that was in flight gets an error result with `toolDenialKind: user-rejected`.

Rules Synopia uses:

- A subagent runs again when a SendMessage result names it (`resumedAgentId`) after its latest end, or when its file has records more than 2 s after that end. It is counted in "N running in the background" and in the sidebar. It ends at its next notification (the JSONL's, or the SDK's `task_notification` matched by its `task_id`) or at the process's end (stopped). The end before says nothing about the new run.
- A shell or monitor of its own with no notification, started in a run before the resume, stays ended with that run.
- A subagent's own subagent (2026-11-27): its meta's `toolUseId` names an Agent step in the parent subagent's file, not the main one; `transcript.ts` `parentOf` sets the `parent` of its `agents` entry, and the sidebar and the panel nest it under that subagent.

Code: `claude-jsonl.ts` `ToolUseResult.resumedAgentId`; `transcript.ts` `resumedAt`, `agentRunning`, `endedRunOf`, `taskEnded`, `parentOf`. Test: `claude-jsonl.test.ts` "toolUseResult …", `scripted-sdk.test.ts` "the states fixture …" (f6f6's nested subagent), `subagent-status.test.ts` (fixture `claude-resume`, invented data).

## Shell edits (`bashEditDiff`)

- A Bash result's `toolUseResult` is `{stdout, stderr, interrupted, isImage, noOutputExpected, staleReadFileStateHint?, bashEditDiff?}`.
- `bashEditDiff` is `{files: [{filePath, hunks, created}], moreFiles, changedFiles}`, or `{files: [], moreFiles, unavailable: true}` when the CLI can't diff (a folder made a git repo after the process started). Hunk lines start with `+`, `-` or a space.
- The CLI writes it only with both the flag setting `bashEditDiffEnabled: true` and a folder in a git repo. Without the setting nothing comes, in a git repo too. With both, `sed -i`, a `python3` write and an `echo >>` were each recorded.
- Outside a git repo Synopia shows no shell-edit rows (decision Q3, 2026-11-24).
- `staleReadFileStateHint` (string) flags a command that changed a file Claude had Read; only `sed -i` was recognised.
- A command that undoes an earlier one records the reverse diff (seen 2026-11-27: a `git merge`, then `git merge --abort`): the same files, `+` and `-` swapped, and the same files in `changedFiles` with no diff. Added up per turn they read `+16 −16`, or no counts for the ones with no diff. Synopia leaves files with no net change out of Files changed (`transcript.js` `netPatches`, test `app/web/test/transcript.test.js`, page check `files`).

Code: `sdk.ts` `buildOptions`, `claude-jsonl.ts` `bashEditOf`, `transcript.ts` `bashPatchesOf`. Source: `.ai-notes/app/README.md` at tag `rearch-base` "Bash edits" (branch `bash-edits`, CLI 2.1.330).

## Plans

- ExitPlanMode's `tool_use` input in the JSONL can hold an older plan revision than `canUseTool`'s `input.plan`: the CLI reads the plan file when it asks, and a revision changed it. The page shows the request's plan while pending. Code: `transcript.ts` `toolUse` (`planOf`).
- The mode before plan mode falls back to `auto` when the transcript has no non-plan `permission-mode` record, even in a folder whose settings say `default`.
- During plan mode the transcript's `requestedModel` can differ from the session's model.

## Fixture rules

- Fixtures under `app/backend/test/fixtures/` are invented, never copied from `~/.claude/projects`.
- Assistant records in fixtures hold one content block each, as the CLI writes them; the records of one response share `message.id`, and block 2 onward of a response has the uuid `<uuid>-b<n>`. `claude-ext/e1e1…` holds a pending AskUserQuestion followed by a later block of the same response.
- Records whose status depends on age are dated at test time; see [Page checks](Page%20checks.md#date-relative-fixtures).
