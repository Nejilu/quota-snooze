# Additional surfaces: support assessment

Updated on 2026-11-17. This assessment distinguishes verified local control paths from surfaces that remain unsupported. Claude Code's existing hook integration is retained.

## Local integration update: 0.2.2

A disposable projectless task was created through the supported desktop `create_thread` tool. The app identified its backend as local Codex, `workspaceKind: projectless`, `threadSource: agent_created_thread`, `mode: default` and `threadStartKind: default`. Its turn was interrupted and resumed through the existing local desktop IPC, without a follow-up message, and completed with `TEST COMPLETE`.

This exposed a genuine detection bug: Quota Snooze excluded top-level `agent_created_thread` snapshots. Version 0.2.2 accepts that observed source as well as `user`, while continuing to exclude child, ephemeral, side and hosted tasks. The local task panel also provides persistent manual Pause/Resume controls.

This verifies the projectless **local Codex-backed work** path. It is not certification of every chat labelled Work, and does not establish control over a ChatGPT-backed hosted Work conversation merely because its tools execute on this computer. A host/runtime ID, not the apparent location of a tool, determines which control adapter applies.

Cowork local remains unsupported. The installed VM service and application code were inspected read-only, but no supported external session stop/resume API was verified. No VM pipe was opened for control, and no process signals, raw stdin injection, callback-routing changes or application-file modifications were used. The existence of a local VM or pipe does not establish a usable pause/resume interface.

## Cloud prototype result

A standalone read-only test successfully listed ChatGPT conversations and read their server-side activity using the existing signed-in account. An in-progress response was identifiable through `async_status: 3` and its message status. No foreground UI automation was needed.

The native app's completion endpoint rejected a separate test-message request with HTTP 403 and "Unusual activity has been detected from your device. Try again later." This does not establish a general prohibition or permanent impossibility, but automatic continuation is not validated. The desktop tools pipe also rejected a call using a distinct Quota Snooze caller identity. No existing conversation was stopped or sent a message during these probes.

The user requires a proven automatic continuation before cloud control is useful. The unconnected experimental write client was removed, and no cloud pause/resume provider or automatic cloud control was enabled in Quota Snooze. Detection alone is not presented as functional cloud support.

## Execution matters more than the task topic

A document, research or planning task running in a local Codex conversation uses the same interruption mechanism as a coding task. Quota Snooze does not inspect the prompt to decide whether work is "code". Its current eligibility checks require a local, user-owned, non-ephemeral Desktop conversation with an identifiable runtime owner. The catalogue must come from Codex Desktop. Cloud conversations and side conversations are excluded.

Being visible inside the same app does not establish that a chat uses this runtime. ChatGPT Chat, ChatGPT Work and Codex can have different owners, identifiers and execution locations. The UI's Stop or Retry label alone does not prove that a continuation preserves an interrupted action.

| Surface | Current behavior | Feasibility and required work |
| --- | --- | --- |
| Local Codex, coding or other work | Supported through Desktop IPC; native goals are preserved | Existing adapter. Snapshot 13 compatibility is included in 0.2.1. |
| Local work backed by Codex, including compatible Work tasks | Local runtime control verified on a disposable projectless task | Top-level app-created tasks are now detected; local IPC Pause/Resume and silent continuation were exercised. A distinct ChatGPT-backed Work conversation is not covered by this result. |
| ChatGPT Work hosted in the cloud | Not managed | Requires discovery of hosted tasks, authenticated owner routing, cloud stop/resume semantics and reconciliation across devices. Desktop access to local files does not make the cloud parent task local. Higher effort than the local adapter. |
| Ordinary ChatGPT Chat | Not managed | Requires a separate conversation/generation adapter and the correct quota source. Reading or sending messages to a chat is insufficient to establish pause or silent resume. Need to verify whether cancellation is reversible or whether continuation requires a new turn/message. No silent-resume guarantee has been established. |
| Local Claude Code in Desktop | Existing experimental hook integration | Holds the original turn at a prompt/tool boundary and releases the hook without text. A tool already running can finish before the next boundary. New hook-enabled sessions are required. |
| Claude Cowork in a local VM | Unsupported in V1 | No supported external stop/resume API was verified. A VM service pipe alone is insufficient. Existing Code hooks are not assumed to control Cowork. |
| Claude Cowork in the cloud | Not managed | Requires a hosted session-control adapter or supported cloud hook/plugin transport. A cloud process cannot use the Windows service's loopback address directly. Desktop being open is relevant to local tools, not proof that the main task runs locally. |

## What the installed apps establish

- Codex Desktop `26.1111.2228.0` declares snapshot version 13, start-turn request version 2 and interruption version 4. Version 4 supplies `expectedTurnId`; version 3 is still accepted without that field. Real local snapshots retain the canonical turn history and owner identity needed by the adapter.
- The current provided desktop thread tools support discovery, reads and follow-up messages across several surfaces. They do not provide a general pause/resume action that this standalone program can assume is available.
- Claude Desktop's installed session-management code includes interruption and message submission. That does not establish a general, silent resume operation for all Cowork sessions. Its Windows-local Code catalogue and hooks are the only path currently integrated here.
- The existing Claude counter reports managed local Code sessions that ran Quota Snooze hooks. It is not a count of all activity in Claude Desktop. A Cowork task can therefore be running while that counter is zero; the panel now states this scope explicitly.

## Product documentation and implications

OpenAI documents ChatGPT Work and Codex as sharing usage limits. A future Work adapter can therefore use the same account-wide quota gate where that allowance applies, while still requiring the correct execution control. The documentation distinguishes hosted Work from local steps and explains that a running turn cannot switch freely between local and cloud execution. It also documents native pause/resume for desktop goals; that does not establish the same capability for every ordinary ChatGPT chat.

Anthropic currently documents Cowork sessions in the cloud and a unified Chat/Cowork experience rolling out across accounts. Local sessions in a VM also exist in the documented Team/Enterprise deployment model. Detecting the actual session type and backend is more reliable than depending on a tab or button label.

## Suggested validation order

1. Validate a disposable **local ChatGPT Work** chat against the existing local owner mechanism. This is the closest candidate for reusing the current control path.
2. Investigate **Cowork's actual backend on the installed account** without stopping the user's ongoing task. Add read-only discovery before adding any control.
3. Exercise stop/resume on disposable Cowork and hosted Work sessions, including manual intervention, lost connections and quota reset recovery. Prefer a native continuation where it is verified; a short visible follow-up may be needed where cancellation ends the turn.
4. Treat ordinary ChatGPT Chat as a distinct adapter with its own verified quota and continuation semantics.

No changes to Cowork, ChatGPT Chat or hosted Work control are included in 0.2.2. Earlier statements that a hosted-backend refusal could categorically never affect anything labelled local were too broad: local tool execution does not by itself establish a locally controllable conversation runtime.

## Sources

- [Use ChatGPT](https://learn.chatgpt.com/docs/use-chatgpt)
- [Get started with ChatGPT Work](https://learn.chatgpt.com/docs/get-started-with-work)
- [Long-running work and desktop goals](https://learn.chatgpt.com/docs/long-running-work)
- [Shared Work and Codex usage](https://learn.chatgpt.com/docs/pricing)
- [Get started with Claude Cowork](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork)
- [Cowork on web, desktop and mobile](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile)
- [Cowork on Team and Enterprise plans](https://support.claude.com/en/articles/13455879-use-claude-cowork-on-team-and-enterprise-plans)
