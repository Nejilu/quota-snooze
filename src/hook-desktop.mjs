import { randomUUID } from "node:crypto";

export const hookConnectionGraceMs = 15000;

export class HookDesktop {
  constructor({ label, gates, endEvents, hookEvents, now = Date.now }) {
    this.label = label;
    this.gates = gates;
    this.endEvents = endEvents;
    this.hookEvents = hookEvents;
    this.now = now;
    this.live = new Map();
    this.recent = new Map();
    this.pendingPauses = new Set();
    this.retiredTurns = new Set();
    this.releaseReceipts = new Set();
    this.confirmedTurns = new Set();
  }

  bind(store) { this.store = store; }

  async observeUnknownSession() { return { action: "continue" }; }
  // Whether a held record survives an end event (overridden by adapters).
  async keepAfterEnd() { return false; }

  // Whether an end event leaves other held actions waiting (overridden by adapters).
  endsHold() { return true; }
  hasHeldAction(task, record) {
    return task.local && !task.active && !task.waiting && task.turnId === record.turnId &&
      [...task.boundaries.values()].some(b => (b.held || !this.requireHoldAck) && this.now() - b.lastSeen < hookConnectionGraceMs);
  }

  async inspect(id) {
    const t = this.live.get(id);
    if (!t) throw Error("The quota hook is no longer connected to this conversation.");
    return { ...t };
  }
  async observe(input) {
    const { sessionId, event, nonce, pid, turnId, held = false } = input;
    if (!this.hookEvents.includes(event) || !/^[\w-]{1,100}$/.test(sessionId ?? "") ||
        !/^[\w-]{1,100}$/.test(nonce ?? "") || !Number.isSafeInteger(pid) || pid <= 0 ||
        (turnId != null && (typeof turnId !== "string" || !/^[\w-]{1,100}$/.test(turnId))))
      throw Error("Invalid quota hook event.");
    if (this.requireHoldAck && this.gates.has(event) && !turnId)
      throw Error("Codex did not supply a turn ID for its quota hook.");
    if (turnId && this.retiredTurns.has(sessionId + ":" + turnId)) return { action: "continue" };
    const key = sessionId + ":" + nonce;
    if (this.recent.has(key)) return { action: "continue" };
    const s = await this.findHookSession(sessionId);
    if (!s) return this.observeUnknownSession({ sessionId, event, nonce, pid });
    let t = this.live.get(s.id);
    const owner = turnId ?? (this.endEvents.has(event) ? t?.hookOwner : null) ?? pid;
    if (turnId && t && this.endEvents.has(event) && t.turnId !== turnId)
      return { action: "continue" };
    if (t?.hookOwner !== owner) {
      if (t && turnId) {
        this.retiredTurns.add(sessionId + ":" + t.turnId);
        while (this.retiredTurns.size > 4096) this.retiredTurns.delete(this.retiredTurns.values().next().value);
      }
      const paused = this.store?.state.paused.find(r => r.id === s.id);
      t = { ...s, local: true, goal: null, waiting: false, active: false,
        // Another process means the application was restarted: the held action died
        // with the old one, so this is a new turn and must not inherit its hold.
        turnId: turnId ?? (paused && (paused.hookOwner == null || paused.hookOwner === owner) ? paused.turnId : randomUUID()),
        turnStatus: "idle", hookOwner: owner, boundaries: new Map() };
      this.live.set(s.id, t);
    }
    if (t.boundaries.has(nonce)) {
      t.boundaries.get(nonce).lastSeen = this.now();
      t.boundaries.get(nonce).held ||= held === true;
      return { action: "check", id: t.id };
    }
    if (event === "UserPromptSubmit") t.turnId = turnId ?? nonce;
    if (this.endEvents.has(event)) {
      const record = this.store?.state.paused.find(r => r.id === t.id);
      if (record && !this.endsHold(t, record, event)) {
        this.remember(key);
        return { action: "continue" };
      }
      const keep = record ? await this.keepAfterEnd(record, event, input).catch(() => false) : false;
      t.active = false;
      t.turnStatus = "completed";
      // A manual interruption/completion invalidates any pending resume.
      t.turnId = keep ? record.turnId : randomUUID();
      for (const [id, b] of t.boundaries) this.remember(sessionId + ":" + id);
      t.boundaries.clear();
      this.pendingPauses.delete(t.id);
      if (record && !keep) {
        this.store.state.paused = this.store.state.paused.filter(r => r.id !== t.id);
        this.store.log(this.label + " turn ended; tracking removed: " + t.title);
        await this.store.save();
      }
    } else if (this.gates.has(event)) {
      const paused = this.store?.state.paused.find(r => r.id === t.id && (!turnId || r.turnId === turnId));
      t.active = !paused || paused.phase === "pausing";
      t.turnStatus = t.active ? "inProgress" : "paused";
      t.boundaries.set(nonce, { key, lastSeen: this.now(), checking: true, held: held === true, event });
      return { action: "check", id: t.id };
    }
    this.remember(key);
    return { action: "continue" };
  }
  verdict(sessionId, nonce) {
    const key = sessionId + ":" + nonce;
    if (this.recent.has(key)) return { action: "continue" };
    const t = [...this.live.values()].find(t => t.cliSessionId === sessionId);
    if (!t?.boundaries.has(nonce)) return { action: "continue" };
    if (this.store?.state.paused.some(r => r.id === t.id && r.turnId === t.turnId && r.phase === "resuming"))
      return { action: "continue" };
    const record = this.store?.state.paused.find(r => r.id === t.id);
    if (t.boundaries.get(nonce).checking || record || this.pendingPauses.has(t.id)) return { action: "wait" };
    if (this.requireHoldAck) {
      t.boundaries.get(nonce).releaseAllowed = true;
      return { action: "continue" };
    }
    t.boundaries.delete(nonce);
    this.remember(key);
    return { action: "continue" };
  }
  completeCheck(sessionId, nonce) {
    const t = [...this.live.values()].find(t => t.cliSessionId === sessionId);
    const boundary = t?.boundaries.get(nonce);
    if (boundary) boundary.checking = false;
  }
  remember(key) {
    this.recent.set(key, this.now());
    // Bound duplicate suppression without retaining messages or tool inputs.
    while (this.recent.size > 4096) this.recent.delete(this.recent.keys().next().value);
  }
  async pause(t) {
    const current = this.live.get(t.id);
    if (!current || current.turnId !== t.turnId) throw Error("The conversation turn changed.");
    if (current.turnStatus === "completed") return null;
    this.pendingPauses.add(t.id);
    current.releaseConfirmed = false;
    if (![...current.boundaries.values()].some(b => this.now() - b.lastSeen < hookConnectionGraceMs && (!this.requireHoldAck || b.held))) {
      const error = Error("Waiting for " + this.label + "'s next action boundary and hook acknowledgement.");
      error.code = "WAITING_FOR_BOUNDARY";
      throw error;
    }
    current.active = false;
    current.turnStatus = "paused";
    return { ...current };
  }
  async resume(t) {
    const current = this.live.get(t.id);
    if (!current || current.turnId !== t.turnId ||
        ![...current.boundaries.values()].some(b => this.now() - b.lastSeen < hookConnectionGraceMs))
      throw Object.assign(Error("The waiting action is unavailable. Check the conversation."), { code: "ACTION_GONE" });
    if (this.requireHoldAck) return { pending: true };
    for (const [nonce, b] of current.boundaries) this.remember(b.key);
    current.boundaries.clear();
    this.pendingPauses.delete(t.id);
    current.active = true;
    current.turnStatus = "inProgress";
  }
  acknowledge({ sessionId, turnId, nonce }) {
    const key = sessionId + ":" + nonce;
    if (this.releaseReceipts.has(key)) return;
    const t = [...this.live.values()].find(t => t.cliSessionId === sessionId && t.turnId === turnId);
    const b = t?.boundaries.get(nonce);
    const record = this.store?.state.paused.find(r => r.id === t?.id && r.turnId === turnId && r.phase === "resuming");
    if (!b || (!record && !b.releaseAllowed)) return;
    this.releaseReceipts.add(key);
    while (this.releaseReceipts.size > 4096) this.releaseReceipts.delete(this.releaseReceipts.values().next().value);
    if (record) {
      t.releaseConfirmed = true;
      this.confirmedTurns.add(record.pauseId ?? record.id + ":" + record.turnId + ":" + record.pausedAt);
      while (this.confirmedTurns.size > 4096) this.confirmedTurns.delete(this.confirmedTurns.values().next().value);
      t.active = b.event !== "Stop";
      t.turnStatus = b.event === "Stop" ? "completed" : "inProgress";
      this.pendingPauses.delete(t.id);
    } else if (b.event === "Stop") {
      t.active = false;
      t.turnStatus = "completed";
    }
    this.remember(b.key);
    t.boundaries.delete(nonce);
  }
  resumeStatus(record) {
    if (this.confirmedTurns.has(record.pauseId ?? record.id + ":" + record.turnId + ":" + record.pausedAt)) return "confirmed";
    const t = this.live.get(record.id);
    if (t?.turnId === record.turnId && t.releaseConfirmed) return "confirmed";
    if (this.now() - (record.resumeRequestedAt ?? 0) < 30000) return "pending";
    return "unconfirmed";
  }
  forget(id) { this.pendingPauses.delete(id); }
}
