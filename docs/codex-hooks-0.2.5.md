# Codex hold regression: 0.2.5

Investigated on 2026-11-26 against Codex Desktop 26.1120.6357.0 (engine runtime 26.1123). Times are Europe/Paris.

## What happened

- 5-hour reserve: 5 %. Three goal conversations ran in parallel on `gpt-6.2-sol` / `xhigh`.
- 04:20:32: remaining reached 5 %. Quota Snooze held hooks in all three conversations (04:20:32, 04:20:39, 04:22:23) and confirmed the pauses.
- Quota kept falling: 0 % at 04:23:56. Codex ended all three turns between 04:24:28 and 04:24:56 with `usageLimitExceeded`; their goals became `usageLimited`.

## Root cause

Every model in Codex's model catalogue now uses `tool_mode: "code_mode_only"`. The model calls one outer `exec` tool (a script cell). Shell, web and patch tools are called from inside that cell, and those nested calls are what fire `PreToolUse`/`PostToolUse`.

When Quota Snooze held a nested tool, the `exec` cell yielded after ~31 s. The model then kept sampling and called `wait` every 1–11 s, cancelling and re-issuing cells. Neither `exec` nor `wait` fires tool hooks (1,440 logged hook events contain no `exec` or `wait`). Each poll was a full `xhigh` model request, so the hold reduced consumption but did not stop it.

## Changes

- **PreModelRequest gate.** Codex runs this hook before every sampling request of a turn (also compaction requests). Holding it stops the model loop itself. It is installed with the other hooks and needs approval in Codex Settings → Hooks. If it is not approved yet, monitoring keeps working with the older hooks and the panel log shows a warning (a missing approval no longer disables monitoring, which would also have blocked resuming actions already held).
- **Missing `turn_id` tolerance.** A PreModelRequest without `turn_id` is attributed to the session's current turn rather than failing open.
- **Fallback for turns Codex already ended.** For every held conversation, Quota Snooze checks (every 30 s, via `thread/turns/list`) whether its turn failed with `usageLimitExceeded`. Such a turn cannot be continued by releasing a hook. When quota renews above both thresholds, Quota Snooze opens the conversation (`codex://threads/<id>`), shows a Windows notification ("Click Resume goal" for goals, "Send a message" otherwise), logs it, and releases the orphaned hook processes.

## Why the fallback cannot restart the turn by itself

- Codex Desktop no longer exposes the `\\.\pipe\codex-ipc` coordination pipe used by the native adapter (thread-follower start/interrupt).
- A second app-server cannot load a conversation open in Desktop: `thread/resume` returns "already has an active writer". Forcing it would risk the conversation's history.
- The Desktop window does not expose an accessibility tree, so a reliable automated click is not available.

Codex unloads an idle conversation a few hours after its turn failed and reports `SessionEnd` (seen at 07:48:59, about 3 h 25 after the failures and 4 minutes before renewal). The first build of 0.2.5 treated that as the user closing the conversation and dropped the three reopens. A held record whose turn failed on the usage limit now survives `SessionEnd`; `Interrupt`, a new turn in the conversation or `SessionEnd` on a live turn still drop it.

A Codex goal stopped on its usage limit shows "Goal hit usage limits (/goal resume)"; Codex does not resume it automatically.

## Verification

- 2026-11-26 07:58: `npm run test:codex-model-hold` passed against the installed engine with quota available: PreModelRequest fired with `turn_id`, the hold was acknowledged, Codex produced no output for 5 s, and the same turn completed after release.
- 68 automated tests pass, including SessionEnd on a stalled conversation, PreModelRequest hold/release, missing `turn_id`, unapproved hook, stalled-turn reopen at renewal and live turns not being treated as stalled.
- Codex's `hooks/list` reports the installed `preModelRequest` hook (untrusted until approved); the six existing hooks stayed trusted.
- `npm run test:codex-model-hold` checks natively that Codex produces no model output while PreModelRequest is held and finishes the same turn after release. It needs the hook approved. With an exhausted quota the released request is rejected and costs nothing.
- Not yet verified: a real multi-hour hold with a code-mode goal.
