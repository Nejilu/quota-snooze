# Codex sign-in recovery: 0.3.2

Investigated on 2026-12-12. This change concerns Codex only.

## Confirmed failure

The monitor's last authentication error at 04:59:42 Europe/Paris was HTTP 401 with `token_revoked` and an invalidated OAuth-token message. Its long-running quota reader did not reload the app's sign-in state. The Codex sign-in file changed around the same time. A newly started reader successfully returned quotas for the currently connected account, establishing that reconnecting the reader was sufficient; no credential refresh, credential edit, or account reauthentication was performed.

Without a valid reading for two minutes, the monitor's existing conservative policy holds running work at hook boundaries. This explains how the authentication failure could also appear as a task being blocked, even with quota available on the newly signed-in account. The Codex poll interval remains 15 seconds; polling the same stale grant more frequently would not resolve it.

The registered Desktop package is `26.1209.2770.0`. The old binary lookup selected a November copy in LocalAppData. Both engines could read the current quota in a new process, so the version mismatch is not established as the cause of the 401, but it is a separate compatibility flaw.

## Fix

- Discover the current registered Windows package with `Get-AppxPackage`, then its bundled `app/resources/codex.exe`. Fall back to the legacy cache for older installations. Explicit executable overrides retain precedence.
- Recheck the selected binary at most once per minute and reconnect the reader after a Desktop update without requiring a Quota Snooze restart.
- Check the local sign-in file's metadata before RPC reads. A changed file restarts only Quota Snooze's own reader; token contents are not read by Quota Snooze or logged.
- On an authentication error, reconnect and retry an allowlisted read once. Never replay a model request, thread mutation or account login/refresh operation. A persistent 401 becomes a short sign-in error instead of a full HTTP response body.
- Invalidate cached Codex quota and cached failures after reader reconnection. A new sign-in bypasses a previous account's error cooldown.
- Re-evaluate only automatic Codex hook pauses against fresh quotas from the new account, with the same live turn and hook ownership. Old account reset dates cannot keep a healthy current account held forever. Manual pauses and unverified/changed turns are not automatically released.
- Concurrent reads wait for initialization. A failed initialization discards the partial reader so subsequent polls can reconnect.

The existing outage-hold policy remains: an actual ongoing authentication/network outage can still cause automatic holds after two minutes. Recovery uses a successful quota read; no estimated quota is substituted.

## Verification

90 automated tests pass, including eight RPC recovery/update tests and three account-switch pause tests. Tests simulate account changes; the user's actual account was not switched or modified.

The installed December engine also passed the isolated `test:codex-model-hold` regression: a real `PreModelRequest` hook was held for five seconds with no model output or turn completion, then the same turn completed after simulated quota recovery. No continuation message was sent. This is a CLI engine integration test, not a foreground Desktop task test or a real five-hour wait.

Production settings and saved monitoring states are preserved. Claude and Antigravity adapters were not changed by this fix.
