# Changelog

The project was called Quota Guard before 0.4.0.

## 0.4.1

The Claude Code panel asks you to sign in when Claude Desktop is missing, instead of showing a file error. The README now says which app sends a notification after a lost pause.

## 0.4.0

Renamed to Quota Snooze. The Antigravity quota is now read at the same pace as Claude's, and Antigravity conversations have the same **Disable/Enable auto-resume** control as the others.

## 0.3.6

Version **0.3.6** lets **Resume** continue a conversation below its threshold while monitoring is on. That conversation then ignores the reached limit until it renews, you press **Pause**, or no quota is left. Other conversations stay held.

## 0.3.5

Version **0.3.5** adds the Codex controls to **Claude Code**: **Pause**, **Resume** and **Disable/Enable auto-resume** for each conversation. For every provider, a manual pause now also works while monitoring is off.

## 0.3.4

Version **0.3.4** reads Claude's quota more often near a threshold, accepts the reset gap where no window is open, and no longer blocks a conversation whose waiting action was lost. Keep Claude open during a hold: closing it destroys the waiting action, and Quota Snooze can then only notify you at renewal. See the [Claude quota notes](docs/claude-quota-0.3.4.md).

## 0.3.3

In **0.3.3**, **Disable auto-resume** keeps a Codex conversation held without removing **Resume**. Use **Enable auto-resume** to restore release on quota recovery, or **Resume** to release the original waiting action manually.

## 0.3.2

Version **0.3.2** reconnects the Codex quota reader after sign-in changes, clears the previous account's cached quota/error, and selects the engine in the registered Windows Desktop package instead of a stale legacy cache. Automatic Codex hook holds are checked against the new account's verified quotas; manual holds remain manual. See [Codex account-switch fix](docs/codex-account-switch-0.3.2.md).

## 0.3.1

Version **0.3.1** adds **Antigravity** (the 2.x desktop agent app). Run `npm run antigravity:install`, then click **Start** in the Antigravity panel. Quota Snooze monitors Antigravity's Gemini 5-hour and weekly limits. It holds Antigravity's `PreInvocation` hook, which runs before every model call, when one of them reaches its threshold, and releases the same turn when that window renews. Claude and GPT models, and models without a quota, are never held. See [Antigravity integration](docs/antigravity.md).

## 0.2.5

Version **0.2.5** makes Codex holds actually stop the model. Current Codex models run tools inside a code-mode `exec` cell; while Quota Snooze held the nested tool, the model kept polling with `wait` (no hooks) and exhausted the quota. Quota Snooze now also holds the **PreModelRequest** hook, which runs before every model request. If Codex still ends a turn on its usage limit, Quota Snooze reopens that conversation with a Windows notification when quota renews. See [0.2.5 notes](docs/codex-hooks-0.2.5.md). After updating, run `npm run codex:install` and approve the new PreModelRequest hook in **Codex Settings → Hooks**.

## 0.2.4

Version 0.2.4 fixes Codex hook pause/resume tracking. The `Stop` hook now holds turn completion through quota renewal, and pause/release states require client acknowledgements. Quota observations and hook lifecycle diagnostics are saved locally. See the [incident and verification notes](docs/codex-hooks-0.2.4.md).

## 0.2.2

Version 0.2.2 also detects top-level app-created local tasks and adds per-conversation **Pause** and **Resume** controls in the **OpenAI local** panel. Compatible Work tasks backed by the same local Codex runtime use this control path. ChatGPT-backed hosted conversations with local tool execution are a different backend and remain unsupported. **Cowork local is not supported by this V1**: no supported external stop/resume API has been verified for its VM runtime.
