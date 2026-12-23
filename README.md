# Quota Snooze

**Pauses Codex, Claude Code and Antigravity before you hit your usage limit, then resumes the same turn when your quota renews.**

Long agent runs usually end badly when quota runs out: the turn fails and someone has to restart it. Quota Snooze holds the agent just before that point and lets it continue later, in the same conversation. It sends no "continue" message and uses no extra tokens.

Windows only. No dependencies, no API key.

## Features

- Separate thresholds for the 5-hour and weekly quotas of each app.
- Automatic pause at the threshold, automatic resume when the quota window renews.
- **Pause** and **Resume** any running conversation by hand, whatever the quota. Resume also works below the threshold.
- **Disable auto-resume** to keep one conversation paused after renewal.
- A small local panel showing quotas, running and paused conversations, and recent activity.

| App | What is covered |
| --- | --- |
| Codex Desktop | Local conversations, including goals |
| Claude Code | Local sessions in the Claude Desktop app |
| Antigravity 2.x | Conversations using Gemini models |

CLI sessions of Codex and Claude Code, WSL, SSH, cloud tasks, Claude Cowork and ordinary chats are not covered.

## Install

You need Windows, [Node.js](https://nodejs.org) 22 or later, and at least one of the apps, signed in.

1. Clone or download this repository to a folder you will keep.
2. Install the hooks for the apps you use:

   ```powershell
   npm run codex:install        # then approve the hooks in Codex Settings > Hooks
   npm run claude:install       # then start a new local Code session
   npm run antigravity:install
   ```

3. Double-click **Open Quota Snooze.cmd**. The panel opens at http://127.0.0.1:47831.
4. Set your thresholds and click **Start** for each app.

Thresholds are **remaining** quota: 10% pauses work when 10% is left.

If you move the folder, run the install commands again. To uninstall, use `codex:remove`, `claude:remove` and `antigravity:remove`. Your other hooks are kept, and existing settings are backed up before the first change.

## Everyday use

- Closing the browser tab does not stop Quota Snooze.
- **Stop** turns off monitoring for one app. Paused conversations stay paused.
- **Shut down Quota Snooze**, or **Close Quota Snooze.cmd**, stops the program and releases everything it was holding.
- It does not start with Windows.
- After a forced **Resume** below the threshold, that conversation may use your reserve until the quota renews, you press **Pause**, or nothing is left.

## How it works

Each app can run a command, called a hook, before a model request or a tool call. Quota Snooze's hook asks the local service whether to continue. When quota is low, the hook simply waits, so the app holds the original action. When quota renews, the hook returns and the action goes ahead.

How often quota is read:

| | Codex | Claude and Antigravity |
| --- | --- | --- |
| Normal | 15 s | 5 min when idle, 1 to 3 min while a conversation runs |
| After a renewal | 15 s | 5 s |
| After HTTP 429 | backs off, up to 30 min | backs off, up to 30 min |

## Limits

- **Pauses happen at the next action**, not mid-sentence. Work already in progress can finish first, so leave a margin.
- **Keep the app open while a conversation is paused.** Closing it destroys the waiting action, and you have to continue by hand. For Claude Code, a Windows notification tells you when quota renews.
- **Internal interfaces.** Quota readings, and parts of the Codex integration, rely on undocumented interfaces. An app update can break them.
- This is a helper, not a guarantee that quota will never run out.

## Privacy and account risk

- The service listens only on `127.0.0.1`. Hooks send it identifiers and event names, never prompts, code or tool arguments. State and logs stay in `data/`.
- **Codex:** quota is requested through the installed Codex engine. Quota Snooze does not read your Codex credentials.
- **Claude:** Quota Snooze decrypts the Claude Desktop credential in memory, for your Windows user only, to ask Anthropic for your quota. It does not save it or send it anywhere else.
- **Antigravity:** quota is requested from the app running on your computer. Quota Snooze does not read your Google credentials.

This is an unofficial project, not affiliated with OpenAI, Anthropic or Google. Some users have reported Google account suspensions linked to third-party Antigravity tools, [including a quota plugin](https://discuss.ai.google.dev/t/appeal-second-suspension-due-to-misidentified-root-cause-in-first-appeal-quota-plugin-was-the-real-issue/139788). Quota Snooze does not reuse Google sign-in tokens, but use it at your own risk.

## Development

```powershell
npm test         # no app or quota needed
npm start        # run in the foreground
npm run doctor   # check connections and quotas without controlling anything
```

`QUOTA_PORT` changes the panel port. `QUOTA_CODEX_PATH` sets the Codex executable.

More detail: [Antigravity](docs/antigravity.md), [Codex compatibility](docs/compatibility.md), [what is supported and why](docs/support-assessment.md), [changelog](CHANGELOG.md).

## License

[MIT](LICENSE)
