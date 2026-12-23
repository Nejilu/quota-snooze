import net from "node:net";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

// Codex Desktop's local coordination protocol (Windows, apps 26.1013 / 26.1111).
// Deliberately never starts a router or takes ownership of a conversation.
export class DesktopIpc extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(40);
  }
  pending = new Map();
  snapshots = new Map();
  buffer = Buffer.alloc(0);
  socket = null;
  clientId = null;
  connecting = null;
  protocolError = null;
  async connect() {
    if (this.clientId && this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.open().finally(() => (this.connecting = null));
    return this.connecting;
  }
  async open() {
    this.buffer = Buffer.alloc(0);
    this.snapshots.clear();
    this.protocolError = null;
    const s = net.createConnection("\\\\.\\pipe\\codex-ipc");
    this.socket = s;
    const fail = (e) => {
      if (this.socket !== s) return;
      this.clientId = null;
      this.socket = null;
      this.snapshots.clear();
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
      this.emit("disconnect", e);
    };
    s.on("error", fail);
    s.on("close", () => fail(Error("Codex Desktop disconnected.")));
    s.on("data", (c) => {
      try {
        this.buffer = Buffer.concat([this.buffer, c]);
        while (this.buffer.length >= 4) {
          const n = this.buffer.readUInt32LE();
          if (n < 1 || n > 268435456) throw Error("Invalid Codex frame");
          if (this.buffer.length < n + 4) break;
          const m = JSON.parse(this.buffer.subarray(4, n + 4).toString("utf8"));
          this.buffer = this.buffer.subarray(n + 4);
          this.handle(m);
        }
      } catch (e) {
        fail(e);
        s.destroy();
      }
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        s.destroy();
        reject(Error("Codex Desktop was not found."));
      }, 4000);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      s.once("error", (e) => {
        clearTimeout(timer);
        reject(e.code === "ENOENT"
          ? Error("Codex Desktop's local conversation connection is unavailable.", { cause: e })
          : e);
      });
    });
    const init = await this.raw("initialize", { clientType: "quota-snooze" }, 0);
    this.clientId = init.result.clientId;
  }
  send(m) {
    if (!this.socket || this.socket.destroyed)
      throw Error("Codex Desktop is not connected.");
    const p = Buffer.from(JSON.stringify(m)),
      h = Buffer.alloc(4);
    h.writeUInt32LE(p.length);
    this.socket.write(Buffer.concat([h, p]));
  }
  handle(m) {
    if (m.type === "response") {
      const p = this.pending.get(m.requestId);
      if (p) {
        this.pending.delete(m.requestId);
        m.resultType === "error" ? p.reject(Error(m.error)) : p.resolve(m);
      }
      return;
    }
    if (m.type === "client-discovery-request") {
      this.send({
        type: "client-discovery-response",
        requestId: m.requestId,
        response: { canHandle: false },
      });
      return;
    }
    if (m.type !== "broadcast") return;
    if (m.method === "thread-stream-following-status-requested") return;
    if (
      m.method === "thread-stream-state-changed" &&
      m.params?.hostId === "local" &&
      m.params.change?.type === "snapshot"
    ) {
      if (![11, 13].includes(m.version)) {
        this.protocolError = Error(`Unsupported Codex protocol version: ${m.version}. Supported snapshot versions: 11, 13.`);
        this.emit("protocol-error", this.protocolError);
        return;
      }
      const { conversationId, change } = m.params;
      const state = change.conversationState;
      if (!state || state.id !== conversationId || !Array.isArray(state.requests) ||
          (!Array.isArray(state.turns) && !state.turnHistory?.history)) {
        this.protocolError = Error("Invalid Codex conversation snapshot.");
        this.emit("protocol-error", this.protocolError);
        return;
      }
      const summary = summarize({
        state,
        owner: m.sourceClientId,
      });
      summary.protocolVersion = m.version;
      this.snapshots.set(conversationId, {
        summary,
        at: Date.now(),
        owner: m.sourceClientId,
      });
      this.emit("snapshot", conversationId);
    }
  }
  raw(method, params, version, { targetClientId, timeoutMs = 12000 } = {}) {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(Error("Request timed out: " + method));
      }, timeoutMs + 1000);
      this.pending.set(requestId, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.send({
          type: "request",
          requestId,
          sourceClientId: this.clientId ?? "initializing-client",
          version,
          method,
          params,
          targetClientId,
          timeoutMs,
        });
      } catch (e) {
        this.pending.get(requestId).reject(e);
        this.pending.delete(requestId);
      }
    });
  }
  async request(method, params, version, options) {
    await this.connect();
    const r = await this.raw(method, params, version, options);
    return r.result?.method === method ? r.result.result : r.result;
  }
  follow(id, following) {
    this.send({
      type: "broadcast",
      method: "thread-stream-following-changed",
      sourceClientId: this.clientId,
      version: 1,
      params: { conversationId: id, hostId: "local", following },
    });
  }
  async snapshot(id, { timeoutMs = 2500 } = {}) {
    await this.connect();
    if (this.protocolError) throw this.protocolError;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.off("snapshot", handler);
        this.off("disconnect", failed);
        this.off("protocol-error", failed);
      };
      const handler = (key) => {
        if (key === id) {
          done();
          resolve(this.snapshots.get(id));
        }
      };
      const failed = (e) => {
        done();
        reject(e);
      };
      const timer = setTimeout(() => {
        done();
        resolve(null);
      }, timeoutMs);
      this.on("snapshot", handler);
      this.on("disconnect", failed);
      this.on("protocol-error", failed);
      try {
        this.follow(id, false);
        this.follow(id, true);
      } catch (e) {
        failed(e);
      }
    });
  }
  close() {
    for (const id of this.snapshots.keys()) {
      try {
        this.follow(id, false);
      } catch {}
    }
    const s = this.socket;
    this.socket = null;
    this.clientId = null;
    s?.destroy();
    for (const p of this.pending.values()) p.reject(Error("Closing"));
    this.pending.clear();
  }
}

export function summarize(snapshot) {
  if (snapshot.summary) return { ...snapshot.summary };
  const s = snapshot.state;
  const turns = [
    ...(s.turns ?? []),
    ...Object.values(s.turnHistory?.history?.entitiesByKey ?? {}),
  ];
  const real = turns
    .filter((t) => t.turnId)
    .sort((a, b) => (b.turnStartedAtMs ?? 0) - (a.turnStartedAtMs ?? 0));
  const active = real.find((t) => t.status === "inProgress");
  const latest = active ?? real[0];
  return {
    id: s.id,
    title: s.title ?? s.fallbackSearchTitle ?? s.id,
    cwd: s.cwd,
    goal: s.threadGoal ?? null,
    active: !!active,
    turnId: latest?.turnId ?? null,
    turnStatus: latest?.status ?? null,
    waiting: (s.requests?.length ?? 0) > 0,
    goalUpdatedAt: s.threadGoal?.updatedAt ?? null,
    local:
      s.hostId === "local" &&
      ["user", "agent_created_thread"].includes(s.threadSource) &&
      !s.parentThreadId &&
      !s.ephemeral &&
      !s.sideConversation,
    owner: snapshot.owner,
    workspaceKind: s.workspaceKind ?? null,
  };
}
