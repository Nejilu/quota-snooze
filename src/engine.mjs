import { createHash, randomUUID } from "node:crypto";

const legacyDisabled = r => r.phase === "review" && r.error?.startsWith("Automatic resumption disabled.");

export function goalIdentity(g) {
  return g
    ? createHash("sha256")
        .update(JSON.stringify([g.createdAt, g.objective, g.tokenBudget]))
        .digest("hex")
    : null;
}
export function quotaReasons(q, c) {
  return [
    ["five", c.fiveReserve],
    ["weekly", c.weeklyReserve],
  ]
    // An untracked window (Antigravity has no weekly quota, some models no quota).
    .filter(([key, n]) => q[key] && !q[key].untracked && q[key].remaining <= n)
    .map(([key]) => key)
    .concat(q.allowed === false ? ["unavailable"] : []);
}
export function recovered(record, q, c) {
  return Object.entries(record.barriers).every(([key, b]) => {
    if (key === "unavailable") return q.allowed;
    if (key === "unknown") return true;
    const w = q[key],
      reserve = key === "five" ? c.fiveReserve : c.weeklyReserve;
    return (
      w.remaining > reserve &&
      (w.resetsAt > b.resetsAt + 60 ||
        (w.remaining > b.remaining && q.checkedAt >= b.resetsAt * 1000) ||
        reserve < b.reserve)
    );
  });
}
// A computer waking up, or a restarted service, needs a moment before the waiting
// hooks report again. Only then is a silent action considered gone.
const lostGraceMs = 60000;
export class Engine {
  constructor(store, desktop, { now = () => Date.now() } = {}) {
    this.store = store;
    this.desktop = desktop;
    this.label = desktop.label ?? "Codex";
    this.now = now;
    this.quota = null;
    this.threads = [];
    this.error = null;
    this.quotaError = null;
    this.taskError = null;
    this.lastGood = null;
    this.createdAt = now();
    this.running = null;
    this.lastPoll = null;
  }
  tick() {
    if (this.running) return this.running;
    this.running = this.cycle().finally(() => (this.running = null));
    return this.running;
  }
  async cycle() {
    const state = this.store.state;
    let q = null;
    try {
      q = await this.desktop.quotas();
      if (q.checkedAt !== this.quota?.checkedAt) await this.store.audit?.({
        type: "quota", checkedAt: q.checkedAt, five: q.five, weekly: q.weekly, enabled: state.enabled,
      });
      this.quota = q;
      this.lastGood = Math.min(this.now(), q.checkedAt);
      this.error = null;
      this.quotaError = null;
    } catch (e) {
      if (this.quotaError !== e.message) await this.store.audit?.({ type: "quota-error", error: e.message });
      this.quotaError = e.message;
      this.error = e.message;
    }
    try {
      this.threads = await this.desktop.threads();
      this.taskError = null;
    } catch (e) {
      this.threads = [];
      this.taskError = e.message;
      this.error = e.message;
      this.lastPoll = this.now();
      return;
    }
    this.lastPoll = this.now();
    if (!state.enabled && !this.desktop.rebaseAccountPauses && !state.paused.some(r => r.manual)) return;
    const reasons = q
      ? quotaReasons(q, state.config)
      : this.now() - (this.lastGood ?? this.createdAt) > 120000
        ? ["unknown"]
        : [];
    // Providers with per-model quota scope the reading to a conversation's model.
    const scoped = (subject) => (q && this.desktop.quotaFor ? this.desktop.quotaFor(subject, q) : q);
    if (q) await this.expireForced(q, scoped);
    const reasonsFor = (subject) => this.withoutForced(subject.id, scoped(subject),
      q ? quotaReasons(scoped(subject), state.config) : reasons);
    for (const r of [...state.paused]) {
      try {
        // A manual pause is independent of quota monitoring: keep confirming and
        // reconciling it while monitoring is off, or it could never be resumed.
        if (!state.enabled && !r.manual && !(this.desktop.rebaseAccountPauses && r.phase === "resuming")) continue;
        const rq = scoped(r);
        const rReasons = reasonsFor(r);
        if (state.enabled && r.accountId && q?.accountId && r.accountId !== q.accountId) {
          const live = this.threads.find(t => t.id === r.id);
          if (this.desktop.rebaseAccountPauses && !r.manual && ["pausing", "paused"].includes(r.phase) &&
              live?.local && live.turnId === r.turnId && goalIdentity(live.goal) === r.goalIdentity) {
            // A hook owns an existing waiting action, not the signed-in account.
            // Re-evaluate only automatic quota holds against a verified reading
            // from the new account. Old reset dates must not keep it held forever.
            r.accountId = q.accountId;
            r.barriers = Object.fromEntries((rReasons.length ? rReasons : ["unknown"])
              .map(key => [key, this.barrier(key, rq)]));
            r.stalled = false;
            r.error = null;
            this.store.log(this.label + " account changed; automatic hold checked against the current account: " + r.title);
            await this.store.save();
          } else {
            r.phase = "review";
            r.error = "The connected account has changed.";
            await this.store.save();
            continue;
          }
        }
        if (r.phase === "resuming" && this.desktop.requireHoldAck) {
          const status = this.desktop.resumeStatus(r);
          if (status === "pending") continue;
          if (status === "confirmed") {
            this.finish(r, `Continuation acknowledged by the ${this.label} hook: ` + r.title);
            continue;
          }
          r.phase = "review";
          r.error = `The ${this.label} hook did not acknowledge continuation. Check this conversation in ${this.label}.`;
          this.store.log(r.error, "error");
          await this.store.save();
          continue;
        }
        // Fallback: the provider already ended this turn on its usage limit, so
        // releasing a hook cannot continue it. Reopen it for the user at renewal.
        if (this.desktop.turnFailedOnQuota && !r.manual && !r.autoResumeDisabled && ["pausing", "paused"].includes(r.phase)) {
          if (!r.stalled && await this.desktop.turnFailedOnQuota(r).catch(() => false)) {
            r.stalled = true;
            r.error = `${this.label} stopped this turn on its usage limit before the hold. ` +
              "It will be reopened with a notification when quota renews.";
            this.store.log(`${this.label} stopped a turn on its usage limit: ` + r.title, "error");
            await this.store.save();
          }
          if (r.stalled) {
            const live = this.threads.find((t) => t.id === r.id);
            if (live && live.turnId !== r.turnId) {
              this.finish(r, `Activity in ${this.label}; tracking removed: ` + r.title);
              continue;
            }
            if (rq && !rReasons.length && recovered(r, rq, state.config)) {
              const action = await this.desktop.reopenStalled(r);
              this.finish(r, `Quota renewed. Conversation reopened in ${this.label}; ${action}: ` + r.title);
            }
            continue;
          }
        }
        let t = this.threads.find((t) => t.id === r.id);
        if (!t) { // Desktop closed/unloaded: wait for its owner, never take over.
          if (this.desktop.actionLost && !r.manual && r.phase !== "resuming" && rq && !rReasons.length &&
              recovered(r, rq, state.config)) await this.loseAction(r);
          continue;
        }
        // A new turn replaces a record under review; keeping it would hold every
        // later action of the conversation forever.
        if (r.phase === "review" && t.turnId !== r.turnId) {
          this.finish(r, `Activity in ${this.label}; tracking removed: ` + r.title);
          continue;
        }
        if (r.phase === "review") continue;
        if (r.phase === "resuming") {
          if (t.turnId !== r.turnId || t.active) {
            this.finish(r, "Resumption confirmed: " + r.title);
            continue;
          }
          if (t.goal?.status === "active") await this.desktop.pause(t);
          r.phase = "review";
          r.error =
            `Resumption status is uncertain. Check this conversation in ${this.label}.`;
          await this.store.save();
          continue;
        }
        if (t.turnId !== r.turnId) {
          this.finish(r, `Activity in ${this.label}; tracking removed: ` + r.title);
          continue;
        }
        if (goalIdentity(t.goal) !== r.goalIdentity) {
          this.finish(
            r,
            "Goal changed or completed; tracking removed: " + r.title,
          );
          continue;
        }
        if (r.phase === "pausing") {
          if (
            !t.active &&
            t.turnStatus === "completed" &&
            t.goal?.status !== "paused"
          ) {
            this.finish(r, "Task finished before pausing: " + r.title);
            continue;
          }
          if (t.active || t.goal?.status === "active")
            t = await this.desktop.pause(t);
          if (!t) continue;
          r.phase = "paused";
          r.goalUpdatedAt = t.goal?.updatedAt ?? null;
          r.error = null;
          await this.store.save();
        } else if (
          t.active ||
          (t.goal && t.goal.status !== "paused") ||
          (t.goal && t.goal.updatedAt !== r.goalUpdatedAt)
        ) {
          this.finish(r, `Activity in ${this.label}; tracking removed: ` + r.title);
          continue;
        }
        // Add a newly reached weekly barrier while waiting for the 5 h reset.
        if (rq)
          for (const key of rReasons)
            if (!r.barriers[key]) r.barriers[key] = this.barrier(key, rq);
        if (r.manual || r.autoResumeDisabled || !rq || rReasons.length || !recovered(r, rq, state.config)) continue;
        t = await this.desktop.inspect(r.id);
        if (
          t.active ||
          t.waiting ||
          t.turnId !== r.turnId ||
          goalIdentity(t.goal) !== r.goalIdentity ||
          (t.goal &&
            (t.goal.status !== "paused" ||
              t.goal.updatedAt !== r.goalUpdatedAt))
        ) {
          this.finish(
            r,
            "Conversation changed; resumption cancelled: " + r.title,
          );
          continue;
        }
        r.phase = "resuming";
        r.resumeRequestedAt = this.now();
        r.error = null;
        await this.store.save();
        const resumed = await this.desktop.resume(t, r);
        if (!resumed?.pending) this.finish(r, "Resumption sent: " + r.title);
        else this.store.log(`Continuation requested; waiting for the ${this.label} hook: ` + r.title);
      } catch (e) {
        if (e.code === "ACTION_GONE" && this.desktop.actionLost && !r.manual) {
          r.phase = "paused";
          await this.loseAction(r);
          continue;
        }
        // The quota renewed before this conversation reached a boundary: nothing is
        // waiting, so there is nothing left to pause.
        if (e.code === "WAITING_FOR_BOUNDARY" && r.phase === "pausing" && !r.manual) {
          const rq = scoped(r);
          if (rq && !reasonsFor(r).length && recovered(r, rq, state.config)) {
            this.finish(r, "Quota renewed before a pause was needed: " + r.title);
            continue;
          }
        }
        r.error = e.message;
        if (r.phase === "resuming") r.phase = "review";
        if (e.code !== "WAITING_FOR_BOUNDARY")
          this.store.log("Action needs review: " + r.title + " — " + e.message, "error");
        await this.store.save();
      }
    }
    if (state.enabled) {
      for (const t of this.threads) {
        const tReasons = reasonsFor(t);
        if (
          !tReasons.length ||
          !t.local ||
          (!t.active && t.goal?.status !== "active") ||
          state.paused.some((r) => r.id === t.id)
        )
          continue;
        const tq = scoped(t);
        const r = {
          pauseId: randomUUID(),
          id: t.id,
          title: t.title,
          phase: "pausing",
          turnId: t.turnId,
          goal: !!t.goal,
          goalIdentity: goalIdentity(t.goal),
          goalUpdatedAt: null,
          accountId: q?.accountId ?? this.quota?.accountId ?? null,
          ...(t.model ? { model: t.model } : {}),
          ...(t.hookOwner != null ? { hookOwner: t.hookOwner } : {}),
          pausedAt: this.now(),
          barriers: Object.fromEntries(
            tReasons.map((key) => [key, this.barrier(key, tq)]),
          ),
          error: null,
        };
        state.paused.push(r);
        await this.store.save();
        try {
          const after = await this.desktop.pause(t);
          if (!after) {
            this.finish(r, "Task already finished: " + t.title);
            continue;
          }
          r.turnId = after.turnId;
          r.phase = "paused";
          r.goalUpdatedAt = after.goal?.updatedAt ?? null;
          this.store.log("Pause confirmed: " + r.title);
          await this.store.save();
        } catch (e) {
          r.error = e.message;
          if (e.code !== "WAITING_FOR_BOUNDARY")
            this.store.log("Pause needs confirmation: " + r.title + " — " + e.message, "error");
          await this.store.save();
        }
      }
    }
    await this.store.save();
  }
  barrier(key, q) {
    return ["unknown", "unavailable"].includes(key)
      ? {}
      : {
          resetsAt: q[key].resetsAt,
          remaining: q[key].remaining,
          reserve:
            key === "five"
              ? this.store.state.config.fiveReserve
              : this.store.state.config.weeklyReserve,
        };
  }
  // Resume pressed below a threshold: that conversation ignores the limits it was
  // resumed under until they renew, or it would be held again at its next action.
  force(r, q) {
    const now = q ?? (this.quota && this.desktop.quotaFor ? this.desktop.quotaFor(r, this.quota) : this.quota);
    const keys = now ? quotaReasons(now, this.store.state.config) : [];
    if (q && !keys.length) return;
    const barriers = now ? Object.fromEntries(keys.map(key => [key, this.barrier(key, now)])) : { ...r.barriers };
    this.store.state.forced = (this.store.state.forced ?? []).filter(f => f.id !== r.id)
      .concat({ id: r.id, accountId: q?.accountId ?? r.accountId ?? null, ...(r.model ? { model: r.model } : {}), barriers });
    this.store.log("Resumed below the threshold; quota pauses are off for this conversation until renewal: " + r.title);
  }
  unforce(id) {
    if (this.store.state.forced?.some(f => f.id === id))
      this.store.state.forced = this.store.state.forced.filter(f => f.id !== id);
  }
  withoutForced(id, q, reasons) {
    const forced = this.store.state.forced?.find(f => f.id === id);
    if (!forced) return reasons;
    return reasons.filter(key => {
      if (key === "unknown") return false;
      const b = forced.barriers[key];
      // Once the reserve is entirely used the turn would fail: hold it after all.
      return !b || (q?.[key]?.remaining <= 0 && b.remaining > 0);
    });
  }
  async expireForced(q, scoped) {
    const before = this.store.state.forced;
    if (!before?.length) return;
    const after = before.filter(f => {
      if (f.accountId && q.accountId && f.accountId !== q.accountId) return false;
      const fq = scoped(f);
      for (const [key, b] of Object.entries(f.barriers)) {
        const over = key === "unavailable" ? fq.allowed !== false
          : !fq[key] || fq[key].untracked || fq[key].resetsAt > b.resetsAt + 60 ||
            recovered({ barriers: { [key]: b } }, fq, this.store.state.config);
        if (over) delete f.barriers[key];
      }
      return Object.keys(f.barriers).length > 0;
    });
    if (after.length !== before.length) {
      this.store.state.forced = after;
      await this.store.save();
    }
  }
  async loseAction(r) {
    r.lostAt ??= this.now();
    if (this.now() - r.lostAt < lostGraceMs) return;
    if (legacyDisabled(r)) this.finish(r, "Waiting action closed; tracking removed: " + r.title);
    else this.finish(r, "Quota renewed, but the waiting action no longer exists (" + this.desktop.actionLost(r) + "): " + r.title);
    await this.store.save();
  }
  finish(r, message) {
    this.desktop.forget?.(r.id);
    this.store.state.paused = this.store.state.paused.filter((x) => x !== r);
    this.store.log(message);
    void this.store.audit?.({ type: "tracking-finished", id: r.id, turnId: r.turnId, phase: r.phase });
  }
  exclusive(action) {
    if (this.running) return this.running.then(() => this.exclusive(action));
    this.running = Promise.resolve().then(action).finally(() => { this.running = null; });
    return this.running;
  }
  pauseThread(id) {
    return this.exclusive(async () => {
      if (!this.desktop.supportsManualControl) throw Error("Manual control is unavailable for this integration.");
      if (this.store.state.paused.some(r => r.id === id)) return;
      const t = await this.desktop.inspect(id);
      if (!t.local || (!t.active && t.goal?.status !== "active")) throw Error("This local task is not running.");
      const r = { pauseId: randomUUID(), id: t.id, title: t.title, phase: "pausing", turnId: t.turnId,
        goal: !!t.goal, goalIdentity: goalIdentity(t.goal), goalUpdatedAt: null,
        ...(t.model ? { model: t.model } : {}), ...(t.hookOwner != null ? { hookOwner: t.hookOwner } : {}),
        accountId: this.quota?.accountId ?? null, pausedAt: this.now(), barriers: {}, manual: true, error: null };
      this.unforce(t.id);
      this.store.state.paused.push(r);
      await this.store.save();
      try {
        const after = await this.desktop.pause(t);
        if (!after) { this.finish(r, "Task finished before pausing: " + t.title); return; }
        r.turnId = after.turnId;
        r.phase = "paused";
        r.goalUpdatedAt = after.goal?.updatedAt ?? null;
        this.threads = this.threads.filter(t => t.id !== id).concat(after);
        this.store.log("Manual pause confirmed: " + t.title);
      } catch (error) { r.error = error.message; if (error.code !== "WAITING_FOR_BOUNDARY") throw error; }
      finally { await this.store.save(); }
    });
  }
  recoverableHookReview(r) {
    return this.desktop.rebaseAccountPauses && r.phase === "review" && !r.stalled &&
      (legacyDisabled(r) || r.error === "The connected account has changed.");
  }
  setAutoResume(id, enabled) {
    return this.exclusive(async () => {
      if (!this.desktop.rebaseAccountPauses) throw Error("Automatic resume settings are unavailable for this integration.");
      const r = this.store.state.paused.find(r => r.id === id);
      if (!r || r.manual || (!["pausing", "paused"].includes(r.phase) && !legacyDisabled(r)))
        throw Error("Automatic resume settings require a tracked quota pause.");
      if (legacyDisabled(r)) {
        const t = await this.desktop.inspect(id);
        if (!this.desktop.hasHeldAction(t, r)) throw Error("The original waiting action is no longer available in " + this.label + ".");
        r.phase = "paused";
        r.error = null;
      }
      r.autoResumeDisabled = !enabled;
      this.store.log(`Automatic resume ${enabled ? "enabled" : "disabled"}: ` + r.title);
      await this.store.save();
    });
  }
  resumeThread(id) {
    return this.exclusive(async () => {
      if (!this.desktop.supportsManualControl) throw Error("Manual control is unavailable for this integration.");
      const r = this.store.state.paused.find(r => r.id === id);
      const recovering = r && this.recoverableHookReview(r);
      if (!r || (r.phase !== "paused" && !recovering)) throw Error("A confirmed pause is required before resuming.");
      // Resume is the user's explicit choice: neither a low nor an unreadable quota blocks it.
      const q = await this.desktop.quotas().catch(() => null);
      const changedAccount = r.accountId && q?.accountId && r.accountId !== q.accountId;
      if (changedAccount && !this.desktop.rebaseAccountPauses) throw Error("The connected account has changed.");
      const rq = q && this.desktop.quotaFor ? this.desktop.quotaFor(r, q) : q;
      const t = await this.desktop.inspect(id).catch(error => this.releaseLost(r, error));
      if ((recovering || changedAccount) && !this.desktop.hasHeldAction(t, r))
        throw Error("The original waiting action is no longer available in " + this.label + ".");
      if (!t.local || t.active || t.waiting || t.turnId !== r.turnId || goalIdentity(t.goal) !== r.goalIdentity ||
          (t.goal && (t.goal.status !== "paused" || t.goal.updatedAt !== r.goalUpdatedAt))) {
        this.finish(r, "Conversation changed; resumption cancelled: " + r.title);
        await this.store.save();
        throw Error("This conversation changed after the pause. Automatic ownership was removed.");
      }
      if (this.store.state.enabled) this.force(r, rq);
      r.phase = "resuming";
      if (changedAccount) r.accountId = q.accountId;
      r.resumeRequestedAt = this.now();
      r.error = null;
      await this.store.save();
      try {
        const resumed = await this.desktop.resume(t, r);
        if (!resumed?.pending) {
          this.finish(r, "Manual resumption sent: " + r.title);
          this.threads = this.threads.filter(t => t.id !== id).concat({ ...t, active: true });
        }
      } catch (error) {
        this.unforce(r.id);
        if (error.code === "ACTION_GONE") await this.releaseLost(r, error);
        r.phase = "review"; r.error = error.message; throw error;
      }
      finally { await this.store.save(); }
    });
  }
  // Resume was requested, but no waiting action is connected (for example, Claude was
  // closed). Drop the hold: a late hook then continues, and nothing stays blocked.
  async releaseLost(r, error) {
    if (!this.desktop.actionLost) throw error;
    this.finish(r, "Waiting action not connected; hold removed: " + r.title);
    await this.store.save();
    throw Error("The waiting action is not connected, so its hold was removed. If the conversation does not continue, send a message such as \"continue\".");
  }
  async configure(config) {
    if (this.running) await this.running;
    this.store.state.config = config;
    await this.store.save();
  }
  async enable(enabled) {
    if (this.running) await this.running;
    this.store.state.enabled = enabled;
    this.store.log(
      enabled
        ? "Monitoring started."
        : "Monitoring stopped. Paused tasks remain paused.",
    );
    await this.store.save();
  }
  view() {
    const s = this.store.state;
    const running = this.threads
      .filter((t) => t.active)
      .map((t) => ({ id: t.id, title: t.title, goal: !!t.goal, local: !!t.local }));
    return {
      enabled: s.enabled,
      config: s.config,
      quota: this.quota,
      error: this.error,
      quotaError: this.quotaError,
      taskError: this.taskError,
      lastPoll: this.lastPoll,
      active: running.length,
      running,
      loaded: this.threads.length,
      paused: this.desktop.rebaseAccountPauses ? s.paused.map(r => ({
        ...r, canResume: !r.stalled && (r.phase === "paused" || this.recoverableHookReview(r)),
        canSetAutoResume: !r.manual && (["pausing", "paused"].includes(r.phase) || legacyDisabled(r)),
        autoResumeDisabled: r.autoResumeDisabled === true || !!legacyDisabled(r),
      })) : s.paused,
      events: s.events,
      manualControl: this.desktop.supportsManualControl === true,
      quotaStatus: this.desktop.quotaStatus?.() ?? null,
      cowork: this.desktop.coworkStatus?.() ?? null,
    };
  }
}
