import { readdir, readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { HookDesktop, hookConnectionGraceMs } from "./hook-desktop.mjs";
import { ClaudeQuotaReader } from "./claude-quota.mjs";
import { QuotaPace } from "./quota-pace.mjs";
import { hookCommand, windowsNotifier } from "./codex-hooks.mjs";

// Antigravity 2.x (the desktop agent app, not the older VS Code-based IDE) runs
// global lifecycle hooks from ~/.gemini/config/hooks.json. PreInvocation runs
// synchronously before every model call of the agent loop, so holding it stops
// the model itself; Stop runs when the execution loop of a turn terminates.
// Verified on Antigravity 2.35.2: no approval step, a 691200 s timeout is honoured
// and a held PreInvocation keeps the conversation running without a model call.
export const antigravityEvents = ["PreInvocation", "Stop"];
export const antigravityHookName = "quota-snooze";
const legacyHookName = "quota-" + "guard"; // Entry name before the project was renamed.
export const antigravityPrefix = "agy-";
const gates = new Set(["PreInvocation"]);
const endEvents = new Set(["Stop"]);
const languageServer = "exa.language_server_pb.LanguageServerService";
const conversations = "product.v1.ConversationService";
const notRunning = "Antigravity is not running.";
const farFuture = 4102444800; // 2100-01-01, for a window Antigravity does not report.

export function antigravityHookCommand(options) { return hookCommand("antigravity", options); }
export function antigravityHooksFile() { return path.join(os.homedir(), ".gemini", "config", "hooks.json"); }

export function antigravityHookSettings(settings, { remove = false, command = antigravityHookCommand() } = {}) {
  const next = structuredClone(settings ?? {});
  for (const name of [antigravityHookName, legacyHookName]) delete next[name];
  if (!remove) next[antigravityHookName] = {
    PreInvocation: [{ type: "command", command, timeout: 8 * 24 * 60 * 60 }],
    Stop: [{ type: "command", command, timeout: 60 }],
  };
  return next;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}
function newer(a, b) {
  const x = String(a ?? "0").split(".").map(Number), y = String(b ?? "0").split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// The running app's language server writes its local port and CSRF token here.
export async function antigravityHub({ dir = path.join(os.homedir(), ".gemini", "antigravity", "daemon"), alive = pidAlive } = {}) {
  const names = await readdir(dir).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  let best = null;
  for (const name of names.filter(name => /^hub_\d+\.json$/.test(name))) {
    try {
      const hub = JSON.parse(await readFile(path.join(dir, name), "utf8"));
      if (!Number.isInteger(hub.httpPort) || hub.httpPort <= 0 || hub.httpPort > 65535 ||
          typeof hub.csrfToken !== "string" || !/^[\w-]{8,200}$/.test(hub.csrfToken) ||
          !Number.isSafeInteger(hub.pid) || hub.pid <= 0 || !alive(hub.pid)) continue;
      if (!best || newer(hub.lsVersion, best.lsVersion)) best = hub;
    } catch { /* A stale or partially written file is ignored. */ }
  }
  if (!best) throw Error(notRunning);
  return best;
}

export class AntigravityApi {
  constructor({ hub = antigravityHub, fetcher = fetch } = {}) {
    this.hub = hub;
    this.fetcher = fetcher;
    this.current = null;
  }
  async call(service, method, body = {}) {
    for (let attempt = 0; ; attempt++) {
      this.current ??= await this.hub();
      const { httpPort, csrfToken } = this.current;
      try {
        const response = await this.fetcher(`http://127.0.0.1:${httpPort}/${service}/${method}`, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10000), body: JSON.stringify(body),
          headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrfToken, "X-Codeium-Csrf-Token": csrfToken },
        });
        if (!response.ok) throw Error(`Antigravity ${method} failed (HTTP ${response.status}).`);
        return await response.json();
      } catch (error) {
        this.current = null; // The app may have restarted on another port.
        if (attempt) throw error;
      }
    }
  }
}

// Antigravity groups models (e.g. "Gemini Models", "Claude and GPT models"). The
// models of a group share a 5-hour and a weekly limit (RetrieveUserQuotaSummary).
// GetUserStatus says which models are metered at all and gives their IDs.
// protojson omits zero values: a bucket without remainingFraction is exhausted.
const percent = fraction => Math.round(Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0)) * 1000) / 10;
const untracked = { remaining: 100, resetsAt: farFuture, duration: null, untracked: true };
export function parseAntigravityQuota(status, summary, now = Date.now()) {
  const user = status?.userStatus;
  const configs = user?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs)) throw Error("Antigravity did not report model quota. Sign in to Antigravity.");
  if (!Array.isArray(summary?.response?.groups)) throw Error("Antigravity did not report its quota limits.");
  const groups = {}, members = {};
  for (const group of summary.response.groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const bucket = name => buckets.find(b => b?.window === name);
    const five = bucket("5h"), weekly = bucket("weekly");
    if (!five && !weekly) continue;
    const key = String((five ?? weekly).bucketId ?? group.displayName ?? "group")
      .replace(/-(5h|weekly)$/, "").replace(/[^\w.-]/g, "_").slice(0, 40);
    const read = (b, seconds) => {
      if (!b) return { ...untracked };
      const reset = Date.parse(b.resetTime ?? "");
      // A full bucket has no reset time yet: its window starts with the next use.
      return { remaining: percent(b.remainingFraction), duration: seconds / 60,
        resetsAt: Number.isFinite(reset) ? Math.round(reset / 1000) : Math.round(now / 1000) + seconds };
    };
    groups[key] = { label: String(group.displayName || key).slice(0, 60), five: read(five, 5 * 3600), weekly: read(weekly, 7 * 86400) };
    members[key] = new Set(String(group.description ?? "").replace(/^[^:]*:/, "").split(",").map(n => n.trim()).filter(Boolean));
  }
  if (!Object.keys(groups).length) throw Error("Antigravity did not report its quota limits.");
  // Only the Gemini group is monitored: the Claude and GPT group is not used here.
  const monitored = Object.keys(groups).filter(key => /gemini/i.test(key + " " + groups[key].label));
  if (monitored.length) for (const key of Object.keys(groups)) if (!monitored.includes(key)) delete groups[key];
  // Model → group, by display name ("Gemini 4 Neon (High)" belongs to "Gemini 4 Neon").
  // Models of an unmonitored group are left out (never held). A metered model whose
  // group cannot be named is checked against the monitored limits.
  const models = {};
  for (const model of configs) {
    if (typeof model?.modelId !== "string" || !/^[\w.:-]{1,100}$/.test(model.modelId) || !model.quotaInfo) continue;
    const label = String(model.label ?? ""), base = label.replace(/\s*\([^)]*\)$/, "");
    const key = Object.keys(members).find(key => members[key].has(label) || members[key].has(base));
    if (!key) models[model.modelId] = "*";
    else if (groups[key]) models[model.modelId] = key;
  }
  const lowest = window => Object.entries(groups).filter(([, g]) => !g[window].untracked)
    .reduce((a, b) => (!a || b[1][window].remaining < a[1][window].remaining ? b : a), null);
  const headline = window => { const found = lowest(window); return found ? { ...found[1][window], group: found[0] } : { ...untracked }; };
  return {
    checkedAt: now, allowed: true, groups, models,
    // Detects an account switch without keeping the address.
    accountId: "antigravity:" + createHash("sha256").update(String(user.email ?? "")).digest("hex").slice(0, 16),
    five: headline("five"), weekly: headline("weekly"),
  };
}

export class AntigravityDesktop extends HookDesktop {
  constructor({ api = new AntigravityApi(), now = Date.now, notifier = windowsNotifier,
    command = antigravityHookCommand(), hooksFile = antigravityHooksFile(), readText = file => readFile(file, "utf8") } = {}) {
    super({ label: "Antigravity", gates, endEvents, hookEvents: antigravityEvents, now });
    this.api = api;
    this.notifier = notifier;
    this.command = command;
    this.hooksFile = hooksFile;
    this.readText = readText;
    this.requireHoldAck = true;
    this.supportsManualControl = true;
    this.rebaseAccountPauses = true;
    // Each reading may reach Google through the app, so read no more than needed.
    this.pace = new QuotaPace({ now, state: () => this.store?.state });
    this.quotaReader = new ClaudeQuotaReader(
      this.pace.track(async () => {
        const [status, summary] = await Promise.all([this.api.call(languageServer, "GetUserStatus", {}),
          this.api.call(languageServer, "RetrieveUserQuotaSummary", {})]);
        return parseAntigravityQuota(status, summary, now());
      }),
      { now, schedule: q => this.pace.delay(q) });
    this.turns = new Map();
    this.sessions = new Map();
    this.checkedHooksAt = -Infinity;
    this.hookError = null;
  }

  // Antigravity hooks carry no turn ID. A turn runs from the first hook after a
  // Stop to the next Stop, so Quota Snooze numbers turns itself.
  withTurn(event) {
    if (typeof event?.sessionId !== "string") return event;
    let turnId = this.turns.get(event.sessionId);
    if (!turnId) {
      turnId = randomUUID();
      this.turns.set(event.sessionId, turnId);
      while (this.turns.size > 1000) this.turns.delete(this.turns.keys().next().value);
    }
    return { ...event, turnId };
  }
  async observe(event) {
    if (event?.model != null && (typeof event.model !== "string" || !/^[\w.:-]{1,100}$/.test(event.model)))
      throw Error("Invalid quota hook event.");
    const input = this.withTurn(event);
    const result = await super.observe(input);
    if (result.action === "check") {
      this.pace.active();
      // The app has just started: do not wait for the retry delay (a local check only).
      if (this.quotaReader.state.error === notRunning) this.quotaReader.state.nextAttempt = 0;
    }
    const t = [...this.live.values()].find(t => t.cliSessionId === input.sessionId);
    if (t && input.model) t.model = input.model;
    if (endEvents.has(input.event)) this.turns.delete(input.sessionId);
    return result;
  }
  acknowledge(event) { return super.acknowledge(this.withTurn(event)); }

  // The limits of the conversation's own model group decide. Models without a
  // quota (such as Flash Lite) are never held; "auto" is checked against every group.
  quotaFor(subject, q) {
    const model = subject?.model;
    if (!q.groups || !model || model === "auto") return q;
    const key = q.models?.[model];
    if (key === "*") return q;
    const group = key && q.groups[key];
    if (group) return { ...q, five: { ...group.five, group: key }, weekly: { ...group.weekly, group: key } };
    return { ...q, five: { ...untracked }, weekly: { ...untracked } };
  }

  // Fallback: a turn that Antigravity ended on a quota error before the hold.
  // Releasing the hook cannot revive it; notify the user at renewal instead.
  async keepAfterEnd(record, event, input) {
    if (event !== "Stop" || record.manual || input?.quotaError !== true ||
        !["pausing", "paused"].includes(record.phase)) return false;
    record.quotaStop = true;
    return true;
  }
  async turnFailedOnQuota(record) { return record.quotaStop === true; }
  async reopenStalled(record) {
    const action = "Send a message such as \"continue\"";
    try { this.notifier.notify("Quota Snooze: Antigravity quota renewed", action + " in: " + record.title); } catch {}
    return action;
  }

  quotas() { return this.quotaReader.read(); }
  quotaStatus() { return this.quotaReader.view(); }

  async threads() {
    if (this.now() - this.checkedHooksAt >= 15000) {
      this.checkedHooksAt = this.now();
      try {
        const settings = JSON.parse((await this.readText(this.hooksFile)).trimStart());
        const hook = settings?.[antigravityHookName];
        const ok = hook && hook.enabled !== false && antigravityEvents.every(event =>
          Array.isArray(hook[event]) && hook[event].some(handler => handler?.command === this.command));
        this.hookError = ok ? null : "Run npm run antigravity:install to add the Quota Snooze hooks to Antigravity.";
      } catch (error) {
        this.hookError = error.code === "ENOENT" || error instanceof SyntaxError
          ? "Run npm run antigravity:install to add the Quota Snooze hooks to Antigravity."
          : "Quota Snooze could not read Antigravity's hooks.json.";
      }
    }
    if (this.hookError) throw Error(this.hookError);
    return [...this.live.values()].filter(task => task.turnStatus !== "paused" ||
      [...task.boundaries.values()].some(boundary => this.now() - boundary.lastSeen < hookConnectionGraceMs));
  }

  async findHookSession(sessionId) {
    if (!/^[\w-]{1,100}$/.test(sessionId ?? "")) return null;
    const cached = this.sessions.get(sessionId);
    // Titles are generated after the first turn: refresh them once a minute.
    if (cached && this.now() - cached.fetchedAt < 60000) return cached.session;
    let title = cached?.session.title ?? "Antigravity conversation";
    try {
      const { annotations, state } = await this.api.call(conversations, "GetConversation", { conversationId: sessionId });
      title = annotations?.title || state?.summary?.split(/[\r\n]/)[0] || title;
    } catch { /* The hook still comes from the local app; keep the last title. */ }
    const session = { id: antigravityPrefix + sessionId, cliSessionId: sessionId, title: title.slice(0, 160) };
    this.sessions.delete(sessionId);
    if (this.sessions.size >= 500) this.sessions.delete(this.sessions.keys().next().value);
    this.sessions.set(sessionId, { session, fetchedAt: this.now() });
    const live = this.live.get(session.id);
    if (live) live.title = session.title;
    return session;
  }

  close() {}
}
