# Integration and validation

Quota Snooze uses the local `codex app-server` protocol to read quotas, list conversations and manage native goal state. It uses Codex Desktop's local coordination pipe to interrupt and start turns in the process that owns each conversation.

The adapter does not edit Codex application files, session logs or SQLite databases directly. It does not start a replacement desktop router or take over a conversation's ownership.

## Native goals

Goal status changes use the protocol's `automatic` origin. This preserves the existing objective, budget and usage counters without opening a second writer on the conversation log. The adapter starts an empty continuation through the desktop owner (`input: []`). Neither goals nor ordinary tasks receive a user message or additional instruction.

Codex may briefly show a cached goal status until its next native notification. Quota Snooze reads the persisted goal status when checking eligibility for pause or resumption.

## Quota recovery

A clock passing the expected reset time is insufficient. Quota Snooze requires a successful quota reading above the configured thresholds, plus an observed renewal or recovery of each blocking window. Lowering a threshold explicitly can also release a pause.

The weekly quota remains a separate gate. Resetting the 5-hour window cannot resume work if the weekly threshold is still reached.

## Scope and limitations

- Windows only. The desktop connection uses the local `codex-ipc` named pipe.
- Desktop snapshot protocol versions 11 and 13 are supported. The IPC interface is internal and may change. Unknown versions report their observed version in the error.
- Conversations must be loaded in Codex Desktop. Background conversations are supported; unloaded ones wait until opened again.
- Ordinary tasks continue from their existing conversation context without a follow-up message. An interrupted system command is not restored at an exact instruction.
- Resume failures never trigger a fallback text message. Uncertain results require review instead.
- CLI, cloud and side conversations are not managed. Native interruption of a parent task also requests cleanup of its descendants.
- Polling and interruption are not instantaneous. Concurrent tasks can consume additional quota before all interruptions finish.

## Validation

Manual integration testing used Codex Desktop `26.1013.4894.0`, engine `0.163.0-alpha.10.2` and Node.js `22.14.0` on Windows.

- Read the connected account's actual 300-minute and 10,080-minute quota windows and compared them with the app's readings.
- Started, interrupted and resumed an ordinary task in the same desktop conversation.
- Paused and reactivated a native goal, preserved its objective and counters, and observed it finish.
- Checked panel settings, Start/Stop, persistence, desktop layout and mobile layout.

The automated suite covers quota gates, simulated reset observations, stale readings, manual intervention, account changes, persistence, uncertain resumption, concurrent polls, protocol compatibility and HTTP request protection. It does not consume Codex quota.

A real multi-hour quota reset was not awaited during testing. Reset conditions are exercised with simulated quota readings; pause and resume commands were tested against the actual desktop app.

Silent goal continuation was additionally verified with Codex Desktop `26.1016.6573.0` and engine `0.163.0-alpha.11`: changing goal state from the external reader alone did not start a turn; an empty continuation through the desktop owner completed the goal with no `userMessage` item added to its history.

An ordinary task without a goal was also started, interrupted and resumed through the adapter with empty input. It completed its original command and final reply. Its history contained exactly one `userMessage` item: the initial request. These tests do not establish any expiration time for a pause, and no timeout-related need for a follow-up message is assumed.

On 2026-11-17, the adapter was updated for Codex Desktop `26.1111.2228.0`. Its installed application declares snapshot version 13 and interruption version 4 with `expectedTurnId`, while retaining interruption version 3 for callers without a target turn. Read-only integration checks verified real quota reads, snapshot parsing and active task detection. The adapter keeps version 11 compatibility and uses version 4 only for a version 13 snapshot with a known turn ID. Automated tests verify this dispatch and reject malformed or unknown snapshots.

The panel now renders both providers at once. Headless Chrome checks cover independent controls and settings, conversation titles, retained in-progress edits and expanded lists, unique element IDs and mobile layout.

Version 0.2.2 additionally accepts top-level `agent_created_thread` local snapshots. A projectless test task created by the desktop tools exposed this source and was previously omitted. Parent/child, ephemeral, side and hosted conversations remain excluded. The `OpenAI local` panel adds authenticated per-task Pause/Resume commands; manual pauses remain held until explicitly resumed. Resume still uses empty input.

Live tests created a disposable projectless local task, interrupted and resumed it twice, and observed `TEST COMPLETE`. One cycle exercised Quota Snooze's HTTP control API with an isolated state directory, including persistent manual ownership. Desktop snapshots confirmed empty continuation input and no added user-message item. Because desktop-tool prompts are represented as tool outputs in this task, counting `userMessage` items alone is insufficient; continuation request parameters and turn contents were checked directly. The native interrupt ends the active turn; an already-running external command can finish, and continuation may run a command again. This test used harmless waits only.

These results apply to local Codex-backed work. They do not certify a distinct ChatGPT-backed Work conversation with local tools, and Cowork's VM runtime remains unsupported. No Cowork pipe mutation, process suspension, raw stdin injection or callback rewriting was used.

## References

- [Codex App Server](https://learn.chatgpt.com/docs/app-server)
- [Using Goals in Codex](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)

## Experimental Claude Code integration

Claude Desktop does not expose the Codex coordination pipe. This adapter uses documented synchronous command hooks (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`) to hold an action before the turn proceeds. Completion hooks clear runtime activity. Only a session also discovered in the current Desktop account's local session catalogue is eligible; a CLI session merely sharing the settings is ignored.

The adapter does not invoke Retry, insert text, modify transcripts, freeze a process, or move a task to a different host. Releasing a hook continues through Claude's normal permission flow. It does not approve an action. A pending pause is shown separately from a confirmed hold until a hook reaches a boundary.

Quota reads use the signed-in Desktop account's cached OAuth grant and the first-party usage endpoint. The encrypted cache is read with Windows DPAPI and Chromium's v10 AES-GCM format. Tokens stay in process memory; neither credentials nor full endpoint responses are logged or exposed by HTTP. Cached reads keep their original observation time and last at most one minute. Credentials are never refreshed or written by Quota Snooze.

Hook waits poll an authenticated loopback endpoint with reduced metadata. Once a wait is acknowledged, a temporary service outage leaves the hook waiting. Persistent owned pauses are reconciled on reconnection. If the Claude process or action disappears, automatic continuation is refused. The configured hook timeout is eight days; this is a timeout limit, not evidence of long-duration reliability.

Validation on 2026-11-17 used Claude Desktop 5.11492.5.0's installed Claude Code engine 2.1.325:

- Read actual 5-hour and weekly account quotas without foreground UI automation.
- Discovered the installed Desktop's local conversation metadata.
- Ran an isolated CLI test using that installed engine, the same hook script and an isolated test service. Held an original `Read` action for three seconds, then released it by lowering the threshold. The action completed once, with no resume prompt.
- Verified independent provider settings, Start/Stop, persistence, desktop and mobile layouts in headless Chrome.
- Automated tests cover observed quota renewal, pending and confirmed holds, hook reconnection, stale actions, account isolation, request protection, hook privacy and reversible installation.

The isolated engine test is **not** an end-to-end test of a new Claude Desktop chat. Long waits, Desktop cancellation/restart behavior and all agent loop variants remain unverified. Existing Desktop sessions do not automatically acquire newly installed hooks. Use the panel's 100% threshold trial in a disposable new local Code chat to check your installed Desktop version.

- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
- [Claude Code Desktop](https://code.claude.com/docs/en/desktop)
