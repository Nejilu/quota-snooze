import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HookDesktop, hookConnectionGraceMs } from "./hook-desktop.mjs";
import { ClaudeQuotaReader } from "./claude-quota.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
// PreModelRequest runs before every sampling request of a turn. Code-mode models
// (all current Codex models use tool_mode "code_mode_only") call shell/web tools
// from inside an `exec` cell that yields after ~30 s; the model then keeps polling
// with `wait`, and neither `exec` nor `wait` fires tool hooks. Holding only the
// nested tool therefore left the model sampling until the quota was exhausted.
// Holding PreModelRequest stops the model loop itself.
const gates = new Set(["UserPromptSubmit", "PreModelRequest", "PreToolUse", "PostToolUse", "Stop"]);
const endEvents = new Set(["Interrupt", "SessionEnd"]);
export const codexEvents = [...gates, ...endEvents];
// Hooks added after the first release. A missing approval for these must not stop
// monitoring (and thereby block resumption of actions already held); it is reported.
export const codexOptionalEvents = new Set(["PreModelRequest"]);
export const codexHookPrefix = "codex-hook:";

export function codexHookCommand({ rootDir = root } = {}) { return hookCommand("codex", { rootDir }); }

// PowerShell -EncodedCommand avoids cmd.exe quoting rules for paths with spaces.
export function hookCommand(provider, { rootDir = root } = {}) {
  const script = path.join(rootDir, "src", "claude-hook.mjs");
  const control = path.join(rootDir, "data", provider, "hook-control.json");
  const ps = ["&", process.execPath, script, control, provider]
    .map((arg, index) => index ? "'" + arg.replaceAll("'", "''") + "'" : arg)
    .join(" ");
  return "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + Buffer.from(ps, "utf16le").toString("base64");
}

// Best-effort desktop signals. Text reaches PowerShell through environment
// variables and is XML-escaped there, never interpolated into the script.
export const windowsNotifier = {
  open(url) {
    if (!/^codex:\/\/threads\/[\w-]{1,100}$/.test(url)) throw Error("Invalid Codex link");
    spawn("explorer.exe", [url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  },
  notify(title, body) {
    const script = [
      "$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
      "$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
      "$t = [Security.SecurityElement]::Escape($env:QG_TITLE); $b = [Security.SecurityElement]::Escape($env:QG_BODY)",
      "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
      "$x.LoadXml(\"<toast scenario='reminder'><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual><actions><action content='OK' arguments='dismiss' activationType='system'/></actions></toast>\")",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
    ].join("\n");
    spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      detached: true, stdio: "ignore", windowsHide: true,
      env: { ...process.env, QG_TITLE: String(title).slice(0, 200), QG_BODY: String(body).slice(0, 400) },
    }).unref();
  },
};

export class CodexHookDesktop extends HookDesktop {
  constructor(desktop, { now = Date.now, command = codexHookCommand(), notifier = windowsNotifier } = {}) {
    super({ label: "Codex", gates, endEvents, hookEvents: codexEvents, now });
    this.desktop = desktop;
    this.requireHoldAck = true;
    this.supportsManualControl = true;
    this.rebaseAccountPauses = true;
    this.command = command;
    this.quotaReader = new ClaudeQuotaReader(() => desktop.quotas(), { now, interval: 15000 });
    this.checkedHooksAt = -Infinity;
    this.hookError = null;
    this.hookWarning = null;
    this.sessions = new Map();
    this.stallChecks = new Map();
    this.notifier = notifier;
  }

  // Older engines may omit turn_id on PreModelRequest. Attribute it to the turn
  // already known for this session instead of failing open.
  withTurn(event) {
    if (event?.event !== "PreModelRequest" || event.turnId) return event;
    const t = [...this.live.values()].find(t => t.cliSessionId === event.sessionId);
    return t?.turnId ? { ...event, turnId: t.turnId } : event;
  }
  observe(event) { return super.observe(this.withTurn(event)); }
  acknowledge(event) { return super.acknowledge(this.withTurn(event)); }

  // Fallback for a turn that Codex already ended on its usage limit (the hold came
  // too late, or the PreModelRequest hook was not approved). Releasing its hooks
  // cannot revive that turn. Codex Desktop no longer exposes its coordination pipe
  // and rejects a second app-server on a loaded thread ("already has an active
  // writer"), so the turn cannot be restarted from here without risking the
  // conversation. Detect it, and reopen it for the user when quota renews.
  async turnFailedOnQuota(record) {
    const threadId = record.id.slice(codexHookPrefix.length);
    if (!record.id.startsWith(codexHookPrefix) || !/^[\w-]{1,100}$/.test(threadId)) return false;
    const key = record.pauseId ?? record.id + ":" + record.turnId;
    if (this.now() - (this.stallChecks.get(key) ?? -Infinity) < 30000) return false;
    this.stallChecks.set(key, this.now());
    while (this.stallChecks.size > 512) this.stallChecks.delete(this.stallChecks.keys().next().value);
    return this.failedOnQuota(threadId, record.turnId);
  }

  async failedOnQuota(threadId, turnId) {
    const { data } = await this.desktop.rpc.call("thread/turns/list", { threadId, limit: 5 });
    const turn = (data ?? []).find(turn => turn.id === turnId);
    return turn?.status === "failed" && turn.error?.codexErrorInfo === "usageLimitExceeded";
  }

  // Codex unloads an idle conversation after a few hours and reports SessionEnd.
  // A turn already stopped on its usage limit is still waiting for the user to
  // resume it, so keep it for the reopen at quota renewal. Interrupt still drops it.
  async keepAfterEnd(record, event) {
    if (event !== "SessionEnd" || record.manual || !["pausing", "paused"].includes(record.phase)) return false;
    if (record.stalled) return true;
    const threadId = record.id.slice(codexHookPrefix.length);
    return record.id.startsWith(codexHookPrefix) && /^[\w-]{1,100}$/.test(threadId) &&
      this.failedOnQuota(threadId, record.turnId);
  }

  async reopenStalled(record) {
    const threadId = record.id.slice(codexHookPrefix.length);
    let goal = null;
    try { ({ goal } = await this.desktop.rpc.call("thread/goal/get", { threadId })); } catch {}
    const action = goal && goal.status !== "active" && goal.status !== "complete"
      ? "Click Resume goal (or type /goal resume)" : "Send a message such as \"continue\"";
    try { this.notifier.open("codex://threads/" + threadId); } catch {}
    try { this.notifier.notify("Quota Snooze: Codex quota renewed", action + " in: " + record.title); } catch {}
    return action;
  }

  async quotas() {
    // Detect account changes before serving a cached quota or cached 401. The
    // reader's credential check inspects file metadata only, never token text.
    if (this.desktop.rpc.connect) {
      await this.desktop.rpc.connect();
      if (this.readerGeneration !== this.desktop.rpc.generation) {
        if (this.readerGeneration !== undefined) this.sessions.clear();
        this.readerGeneration = this.desktop.rpc.generation;
        this.quotaReader.state.nextAttempt = 0;
        this.quotaReader.state.quota = null;
        this.checkedHooksAt = -Infinity;
      }
    }
    try { return await this.quotaReader.read(); }
    finally { this.readerGeneration = this.desktop.rpc.generation; }
  }
  quotaStatus() { return this.quotaReader.view(); }

  async threads() {
    if (this.now() - this.checkedHooksAt >= 15000) {
      this.checkedHooksAt = this.now();
      try {
        const result = await this.desktop.rpc.call("hooks/list", { cwds: [os.homedir()] });
        const hooks = result.data.flatMap(entry => entry.hooks).filter(hook => hook.command === this.command);
        const normalize = name => String(name ?? "").toLowerCase().replaceAll("_", "");
        const approved = event => hooks.some(hook =>
          hook.enabled && hook.trustStatus === "trusted" && normalize(hook.eventName) === normalize(event));
        this.hookError = codexEvents.filter(event => !codexOptionalEvents.has(event)).every(approved)
          ? null
          : "Approve the Quota Snooze hooks in Codex Settings > Hooks to enable automatic pauses.";
        const missing = [...codexOptionalEvents].filter(event => !approved(event));
        const warning = missing.length
          ? "Approve the Quota Snooze " + missing.join(", ") + " hook in Codex Settings > Hooks. " +
            "Without it, a held conversation can keep calling the model and use quota."
          : null;
        if (warning && warning !== this.hookWarning) this.store?.log(warning, "error");
        this.hookWarning = warning;
      } catch {
        this.hookError = "Codex could not verify the Quota Snooze hooks.";
      }
    }
    if (this.hookError) throw Error(this.hookError);
    return [...this.live.values()].filter(task => task.turnStatus !== "paused" ||
      [...task.boundaries.values()].some(boundary => this.now() - boundary.lastSeen < hookConnectionGraceMs));
  }

  async findHookSession(sessionId) {
    if (this.sessions.has(sessionId)) return this.sessions.get(sessionId);
    try {
      const { thread } = await this.desktop.rpc.call("thread/read", { threadId: sessionId, includeTurns: false });
      if (thread.originator !== "Codex Desktop" || thread.ephemeral || thread.parentThreadId ||
          thread.attachedToThreadId || !["user", "agent_created_thread"].includes(thread.threadSource) ||
          !/^[A-Za-z]:[\\/]/.test(thread.cwd ?? "")) return null;
      const session = { id: codexHookPrefix + sessionId, cliSessionId: sessionId,
        title: (thread.name || thread.preview?.split(/[\r\n]/)[0] || "Local Codex conversation").slice(0, 160) };
      if (this.sessions.size >= 500) this.sessions.delete(this.sessions.keys().next().value);
      this.sessions.set(sessionId, session);
      return session;
    } catch {
      return null;
    }
  }

  close() { this.desktop.close(); }
}
