# Claude quota end: 0.3.4

Investigated on 2026-12-22 (Europe/Paris) with Claude Code 2.1.354. Threshold: 10% of the 5-hour window.

## What happened

- 19:31:30: 16% remaining. The next reading, five minutes later (19:36:33), showed 3%. Use reached 2.6% per minute, so the fixed five-minute cache skipped the threshold.
- 19:35:30: both conversations were interrupted by hand. Four subagents of one of them kept running and were held at 19:36:33.
- 20:19:39: closing the Claude window quit the app (its tray icon is disabled), which destroyed the held actions.
- 22:10:20: the first reading after the reset failed because the API returns no reset date until the next request opens a window.
- 22:12:31: nothing was left to release. The record went to review, and a conversation with such a record was held forever if reopened.

## Changes

- **Reading rate.** Every 5 minutes when idle, stopped or already held; at most 3 minutes during activity; down to 1 minute as a threshold gets close, based on recent use. A reading is scheduled 5 seconds after a renewal.
- **Endpoint allowance.** Logs show about one request every two minutes sustained, plus a burst (estimated, not documented by Anthropic: retrying about every minute got HTTP 429 after 26 to 29 minutes). One-minute readings are limited to that burst; repeated failures retry every two minutes instead of every minute.
- **Unopened window.** Null reset dates with no use count as a full quota. A missing field, or a used window without a reset date, is still an error.
- **Lost actions.** If the waiting action no longer exists at renewal (Claude closed, action cancelled), a Windows notification names the conversation after a one-minute grace period and tracking ends. Quota Snooze still sends no message.
- **Reopened conversations.** A new turn or a restarted Claude process replaces an old record instead of being held by it.
- **Pending pauses** that never reached a boundary are dropped at renewal.
- `data/claude/hooks.jsonl` records hook start, hold and release identifiers, as for Codex.

## Verification

- 100 automated tests, including a replay of the evening's consumption.
- Real hold in Claude Desktop at 22:36: two active conversations held, then continued in the same turn when the threshold was restored.
- Not verified: a real end of quota and a multi-hour hold with this version.
