import { CodexRpc } from "./rpc.mjs";
import { DesktopIpc, summarize } from "./ipc.mjs";

export class Desktop {
  constructor() {
    this.supportsManualControl = true;
    this.rpc = new CodexRpc();
    this.ipc = new DesktopIpc();
    this.known = new Set();
  }
  async quotas() {
    const r = await this.rpc.call("account/rateLimits/read");
    const bucket = r.rateLimitsByLimitId?.codex ?? r.rateLimits;
    if (!bucket || (bucket.limitId && bucket.limitId !== "codex"))
      throw Error("Primary Codex quota is unavailable.");
    const windows = [bucket.primary, bucket.secondary].filter(Boolean);
    const normalize = (w) =>
      w &&
      Number.isFinite(w.usedPercent) &&
      w.usedPercent >= 0 &&
      w.usedPercent <= 100 &&
      Number.isFinite(w.resetsAt)
        ? {
            remaining: 100 - w.usedPercent,
            resetsAt: w.resetsAt,
            duration: w.windowDurationMins,
          }
        : null;
    const five = normalize(windows.find((w) => w.windowDurationMins === 300));
    const weekly = normalize(
      windows.find((w) => w.windowDurationMins === 10080),
    );
    if (!five || !weekly)
      throw Error("5-hour or weekly quota window is unavailable.");
    return {
      five,
      weekly,
      accountId: r.accountId,
      allowed: r.ordinaryUsageAllowed !== false,
      checkedAt: Date.now(),
    };
  }
  async threads() {
    await this.ipc.connect();
    // Persisted catalogue is for discovery only. Runtime status always comes from
    // the owning desktop process: another app-server sees live threads as unloaded.
    let cursor = null;
    do {
      const r = await this.rpc.call("thread/list", {
        limit: 100,
        cursor,
        archived: false,
        sortKey: "updated_at",
        useStateDbOnly: true,
      });
      for (const t of r.data ?? [])
        if (
          (!t.threadSource || ["user", "agent_created_thread"].includes(t.threadSource)) &&
          t.originator === "Codex Desktop" &&
          !t.parentThreadId
        )
          this.known.add(t.id);
      cursor = r.nextCursor;
    } while (cursor);
    const result = [];
    const ids = [...this.known];
    // Small batches avoid saturating the desktop router on large histories.
    for (let i = 0; i < ids.length; i += 12) {
      const snapshots = await Promise.all(
        ids
          .slice(i, i + 12)
          .map((id) => this.ipc.snapshot(id, { timeoutMs: 400 })),
      );
      for (const s of snapshots)
        if (s) {
          const t = summarize(s);
          if (t.local) result.push(t);
        }
    }
    for (const t of result)
      t.goal = (
        await this.rpc.call("thread/goal/get", { threadId: t.id })
      ).goal;
    return result;
  }
  async inspect(id) {
    const s = await this.ipc.snapshot(id);
    if (!s) throw Error("Conversation is not loaded in Codex.");
    const t = summarize(s);
    t.goal = (await this.rpc.call("thread/goal/get", { threadId: id })).goal;
    return t;
  }
  async pause(t) {
    const current = await this.inspect(t.id);
    if (!current.local) throw Error("Only a supported local desktop task can be paused.");
    if (!current.active && current.goal?.status !== "active") return null;
    if (current.turnId !== t.turnId)
      throw Error("The turn changed; retrying on the next check.");
    if (current.goal?.status === "active")
      await this.rpc.call("thread/goal/set", {
        threadId: t.id,
        status: "paused",
        origin: "automatic",
      });
    const targetedInterrupt = current.protocolVersion === 13 && typeof current.turnId === "string";
    const r = await this.ipc.request(
      "thread-follower-interrupt-turn",
      { conversationId: t.id, mode: "system",
        ...(targetedInterrupt ? { expectedTurnId: current.turnId } : {}),
      },
      targetedInterrupt ? 4 : 3,
      { targetClientId: current.owner },
    );
    if (r?.goalPauseError) throw Error(r.goalPauseError);
    const after = await this.inspect(t.id);
    if (after.active)
      throw Error("Codex has not confirmed the interruption yet.");
    if (t.goal?.status === "active" && after.goal?.status !== "paused")
      throw Error("Goal pause has not been confirmed.");
    return after;
  }
  async resume(t, record) {
    if (!t.local) throw Error("Only a supported local desktop task can be resumed.");
    if (t.active || t.waiting)
      throw Error("Conversation is busy or waiting for input.");
    // Goal state is stored by Codex itself. Do not send the objective again:
    // replacing it would reset its budget and accounting.
    if (record.goal)
      await this.rpc.call("thread/goal/set", {
        threadId: t.id,
        status: "active",
        origin: "automatic",
      });
    const request = {
      threadId: t.id,
      input: [],
    };
    // Continue in the desktop owner without adding a user message or changing
    // the original request. Goals retain their existing objective and counters.
    try {
      const result = await this.ipc.request(
        "thread-follower-start-turn",
        {
          conversationId: t.id,
          turnStart: { request, context: { inheritThreadSettings: true } },
        },
        2,
        { targetClientId: t.owner, timeoutMs: 20000 },
      );
      if (!result?.result?.turn?.id)
        throw Error("Turn resumption has not been confirmed.");
      return result;
    } catch (e) {
      if (record.goal)
        await this.rpc
          .call("thread/goal/set", {
            threadId: t.id,
            status: "paused",
            origin: "automatic",
          })
          .catch(() => {});
      throw e;
    }
  }
  close() {
    this.ipc.close();
    this.rpc.close();
  }
}
