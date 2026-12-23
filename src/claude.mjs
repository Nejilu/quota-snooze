import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { claudeDir, readClaudeQuota } from "./claude-auth.mjs";
import { ClaudeQuotaReader } from "./claude-quota.mjs";
import { QuotaPace } from "./quota-pace.mjs";
import { coworkSessions } from "./cowork.mjs";
import { HookDesktop, hookConnectionGraceMs } from "./hook-desktop.mjs";
import { windowsNotifier } from "./codex-hooks.mjs";

const gates = new Set(["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch"]);
export const claudeEvents = ["SessionStart", ...gates, "Stop", "StopFailure", "SessionEnd"];

export async function claudeSessions(dir = claudeDir()) {
  const config = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"));
  const root = path.join(dir, "claude-code-sessions", config.lastKnownAccountUuid);
  const result = [];
  for (const org of await readdir(root, { withFileTypes: true }).catch(e => {
    if (e.code === "ENOENT") return [];
    throw e;
  })) {
    if (!org.isDirectory()) continue;
    for (const name of await readdir(path.join(root, org.name))) {
      if (!/^local_[\w-]+\.json$/.test(name)) continue;
      try {
        const s = JSON.parse(await readFile(path.join(root, org.name, name), "utf8"));
        // Accept only the Windows-local folder shape observed in Desktop.
        // Unknown host descriptors are excluded rather than treated as local.
        const place = s.folderPlace;
        const localFolder = !place || (typeof place === "object" && place !== null &&
          Object.keys(place).every(key => ["cwd", "realPath"].includes(key)));
        if (s.cliSessionId && !s.isArchived && localFolder && /^[A-Za-z]:[\\/]/.test(s.cwd ?? "")) {
          result.push({ id: s.sessionId, cliSessionId: s.cliSessionId,
            title: s.title || "Untitled conversation", cwd: s.cwd,
            accountId: config.lastKnownAccountUuid + ":" + org.name });
        }
      } catch (e) { if (!(e instanceof SyntaxError) && e.code !== "ENOENT") throw e; }
    }
  }
  return result;
}

// Cooperative, supported hooks hold the original turn at a tool boundary.
// No process suspension, foreground UI, transcript edits or follow-up prompts.
export class ClaudeDesktop extends HookDesktop {
  constructor({ quota = readClaudeQuota, sessions = claudeSessions,
    cowork = sessions === claudeSessions ? coworkSessions : async () => [], now = Date.now,
    notifier = windowsNotifier } = {}) {
    super({ label: "Claude Code", gates, hookEvents: claudeEvents,
      endEvents: new Set(["Stop", "StopFailure", "SessionEnd"]), now });
    this.supportsManualControl = true;
    this.rebaseAccountPauses = true;
    this.readQuota = quota;
    this.readSessions = sessions;
    this.readCowork = cowork;
    this.coworkCatalogue = [];
    this.coworkHooks = new Map();
    this.coworkError = null;
    const real = quota === readClaudeQuota;
    this.notifier = notifier;
    this.pace = new QuotaPace({ now, state: () => this.store?.state });
    this.quotaReader = new ClaudeQuotaReader(this.pace.track(quota), { now, schedule: q => this.pace.delay(q),
      file: real ? ClaudeQuotaReader.defaultFile : null,
      identity: real ? async () => {
        const c = JSON.parse(await readFile(path.join(claudeDir(), "config.json"), "utf8"));
        if (!c.lastKnownAccountUuid) throw Error("Sign in to Claude Desktop first.");
        return c.lastKnownAccountUuid;
      } : null,
    });
    this.catalogue = [];
  }
  bind(store) {
    super.bind(store);
    if (this.quotaReader.file && store.file)
      this.quotaReader.setFile(path.join(path.dirname(store.file), "quota-cache.json"));
  }
  async observe(input) {
    const result = await super.observe(input);
    if (result.action === "check") this.pace.active();
    return result;
  }
  // Closing Claude destroys a waiting action. Keep the record, so its conversation
  // can be announced when quota renews instead of being forgotten silently.
  async keepAfterEnd(record, event) {
    return event === "SessionEnd" && record.phase === "paused" && !record.manual;
  }
  // The main response can end while background agents of the same conversation are
  // held. Its Stop must not release them.
  endsHold(task, record, event) {
    return event === "SessionEnd" || !["pausing", "paused"].includes(record.phase) || task.turnId !== record.turnId ||
      ![...task.boundaries.values()].some(b => this.now() - b.lastSeen < hookConnectionGraceMs);
  }
  actionLost(record) {
    if (!this.catalogue.some(s => s.id === record.id)) return "it was archived or deleted";
    try {
      this.notifier.notify("Quota Snooze: Claude quota renewed", "Send a message such as \"continue\" in: " + record.title);
    } catch {}
    return "Claude was closed or the action was cancelled; send a message such as \"continue\"";
  }
  async quotas() {
    return this.quotaReader.read();
  }
  quotaStatus() { return this.quotaReader.view(); }
  coworkStatus() {
    return { controlSupported: false, error: this.coworkError,
      sessions: this.coworkCatalogue.map(({ id, title, hostLoop, lastActivityAt }) => ({
        id, title, hostLoop, lastActivityAt, hookSeenAt: this.coworkHooks.get(id) ?? null,
      })) };
  }
  async threads() {
    this.catalogue = await this.readSessions();
    try {
      this.coworkCatalogue = await this.readCowork();
      this.coworkError = null;
    } catch (e) { this.coworkCatalogue = []; this.coworkError = e.message; }
    // Only sessions that actually ran our hook have a reliable runtime state.
    return [...this.live.values()].filter(t => {
      const session = this.catalogue.find(s => s.id === t.id);
      if (!session) return false;
      t.title = session.title;
      t.cwd = session.cwd;
      return true;
    });
  }
  async findHookSession(sessionId) {
    this.catalogue = await this.readSessions();
    return this.catalogue.find(s => s.cliSessionId === sessionId);
  }

  observeUnknownSession(event) { return this.observeCowork(event); }

  async observeCowork({ sessionId, event, nonce, pid }) {
    if (!claudeEvents.includes(event) || !/^[\w-]{1,100}$/.test(sessionId ?? "") ||
        !/^[\w-]{1,100}$/.test(nonce ?? "") || !Number.isSafeInteger(pid) || pid <= 0)
      throw Error("Invalid Cowork hook event.");
    try {
      this.coworkCatalogue = await this.readCowork();
      const cowork = this.coworkCatalogue.find(s => s.cliSessionId === sessionId);
      if (cowork) this.coworkHooks.set(cowork.id, this.now());
    } catch { /* Discovery must never interfere with an unmanaged session. */ }
    return { action: "continue" };
  }
  close() {}
}
