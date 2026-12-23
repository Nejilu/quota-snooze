# Codex hook regression: 0.2.4

Investigated on 2026-11-25 against the installed Windows Codex engine. Times below are Europe/Paris (UTC+1).

## Evidence

- Quota Snooze recorded a confirmed pause at 18:46:26. The corresponding Codex rollout still contains subsequent tool calls, reaches 100% used quota at 18:57:11 and completes the turn at 18:57:14. Holding a nested tool hook was insufficient evidence that the entire model turn had stopped.
- The recorded five-hour reset was at 21:52:49. Quota Snooze recorded a release at 21:53:04, but the next actual turn in that rollout starts at 22:11:23. Releasing a hook did not prove that a still-live conversation continued.
- Older events also contain repeated pause/removal cycles. An obsolete callback could replace current turn ownership. The old adapter treated `Stop` as a terminal notification that discarded its tracking, even though Codex runs this hook before completing a turn.
- The configured reserves were 5% remaining for the five-hour window and 2% remaining weekly. The Codex cache interval was 15 seconds, not Claude's five minutes. No historical log of every quota read existed, so exact polling continuity during the incident cannot be reconstructed.

## Change

`Stop` is now a synchronous waiting boundary alongside prompt and tool boundaries. Releasing it returns empty JSON and lets Codex finish the same original turn; it never emits a continuation instruction. This is useful for goals because turn completion cannot advance to another goal turn while its Stop hook remains held.

The client explicitly acknowledges a received wait on its next heartbeat. Only then can Quota Snooze confirm the hold. Release uses a separate, idempotent receipt. The monitor retains a pending release until acknowledgement, and marks it for review after 30 seconds if no receipt arrives. A new pause in the same turn has its own identity, so an old receipt cannot confirm it.

Turn identifiers isolate concurrent hook processes. Late callbacks from a retired turn cannot replace the current turn or remove its pause. Ordinary Stop acknowledgements clear the running indicator; receipts for parallel allowed tools cannot release another held action. Interrupt and session end still invalidate automatic ownership.

Small reset timestamp fluctuations do not establish a new quota window. Local bounded diagnostics now retain each fresh quota observation and reduced hook lifecycle metadata. Version-aware launcher reloads prevent leaving an old daemon running after a source update; the restart endpoint preserves held actions and monitoring settings.

## Verification

- 61 automated tests pass, including missing pause/release acknowledgement, stale callbacks, concurrent actions, repeated holds in one turn, Stop gating, timestamp jitter, API authentication and preserving restarts.
- An isolated test used the actual installed `codex.exe` through its app-server and the existing trusted command hooks. It held `UserPromptSubmit` before the model, released it on a simulated quota renewal, then held `Stop` for 3.5 seconds. No `turn/completed` notification arrived while Stop was held. After a second simulated renewal the same turn completed. Exactly one initial prompt and zero continuation messages were sent.
- This is an installed-engine integration test, not a foreground Desktop UI test or a real five-hour wait. It does not prove that arbitrary app-side background tools stop immediately. A running model response, hosted tool or already launched action can continue before the next synchronous boundary. Keeping a reserve remains necessary.

Reproduce the native test with `npm run test:codex` after installing and approving the Codex hooks. It creates an isolated CLI test conversation and makes one small model request. Test quota values and lifecycle traffic never change the production monitor's thresholds or control address.

References: [Codex hooks](https://learn.chatgpt.com/docs/hooks), including tool coverage, synchronous execution and Stop semantics.
