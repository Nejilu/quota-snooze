# Antigravity integration (0.3.1)

Verified on 2026-11-26 against Antigravity 2.35.2, the desktop agent app. The older VS Code-based "Antigravity IDE" is not supported.

## How it works

- **Hooks.** `npm run antigravity:install` adds one entry, `quota-snooze`, to Antigravity's global `~/.gemini/config/hooks.json` and keeps every other hook (a backup is written before the first change). Antigravity runs these hooks for every conversation, including ones started by the `agy` CLI and scheduled automations. No approval step exists and changes apply to the next model call.
  - `PreInvocation` runs synchronously before **every model call** of the agent loop. Holding it stops the model itself. Its timeout is 691,200 s (8 days).
  - `Stop` runs when a turn's execution loop ends. It ends tracking of the turn and reports whether it ended on a quota error (a boolean only).
- **Quota.** Read every 1 to 5 minutes (same pace as Claude) from the running app's local language server (port and CSRF token from `~/.gemini/antigravity/daemon/hub_*.json`). `RetrieveUserQuotaSummary` returns model **groups** (currently "Gemini Models" and "Claude and GPT models"); the models of a group share a **5-hour limit** and a **weekly limit**. `GetUserStatus` says which models are metered and gives their IDs; a model is assigned to a group by its display name.
- **Gemini only.** Only the Gemini group is monitored; Claude and GPT models are never held. A conversation pauses when the Gemini 5-hour or weekly limit reaches its threshold, and resumes only when that window renews. Models without quota (for example Flash Lite) are never held; a metered model whose group cannot be determined, or "auto", is checked against the Gemini limits. The panel shows the Gemini limits.
- **Turns.** Antigravity hooks carry no turn ID. Quota Snooze treats everything from the first hook after a `Stop` to the next `Stop` as one turn.
- **Release.** When that model's window renews above the threshold, the held `PreInvocation` returns and the same turn continues. No message is sent.
- **Fallback.** If Antigravity ends a turn on a quota error before the hold, releasing the hook cannot continue it. Quota Snooze keeps the conversation and shows a Windows notification at renewal ("Send a message such as continue"). Antigravity's conversation link format is not documented, so the conversation is not opened automatically.

## Data

Hooks send only the conversation ID, event name, model ID, a random event ID, a process ID and, for `Stop`, whether it was a quota error. Prompts, transcripts, file paths and error text are not forwarded. The account e-mail is reduced to a hash used to detect an account change. State is saved in `data/antigravity/`.

## Verification

- `npm test`: 79 tests, including installer merge/removal, group quota parsing (5-hour and weekly; protojson omits a zero fraction), group holds and weekly holds, language-server discovery, hold and release in the same turn, unmetered models, Stop handling, the quota-error fallback, the hook client's payload and the local API route.
- Manual probes on 2.35.2: global hooks run without approval; a 45 s `PreInvocation` hold kept the conversation `RUN_STATE_RUNNING` and `PostInvocation` (model output) came only after release; a 691,200 s timeout is accepted; the hook's `modelName` matches the quota's model IDs.
- `npm run test:antigravity-hold` passed end to end at 08:22 (0.3.0) and again with group quotas (0.3.1): hold acknowledged, no reply for 10 s, release when the threshold was lowered, same turn finished. It temporarily sets the Antigravity threshold to 100%, refuses to run while another Antigravity conversation is running, and restores the settings.
- On 2026-12-23 (0.4.0), checked in the real app: auto-resume turned off and a forced Resume below the threshold, then a manual Pause and Resume with monitoring off. The same turn finished each time.
- Not yet verified: a real multi-hour hold, and the exact `Stop` error text when a quota actually runs out.

Remove the integration with `npm run antigravity:remove`.
