import test from "node:test";
import assert from "node:assert/strict";
import { summarize, DesktopIpc } from "../src/ipc.mjs";
test("canonical desktop history identifies in-flight work even when legacy turns is empty", () => {
  const t = summarize({
    owner: "owner",
    state: {
      id: "a",
      hostId: "local",
      threadSource: "user",
      turns: [],
      turnHistory: {
        history: {
          entitiesByKey: {
            old: { turnId: "old", status: "completed", turnStartedAtMs: 1 },
            new: { turnId: "live", status: "inProgress", turnStartedAtMs: 2 },
          },
        },
      },
      requests: [],
    },
  });
  assert.equal(t.active, true);
  assert.equal(t.turnId, "live");
  assert.equal(t.local, true);
});
test("unsupported desktop protocol is reported rather than showing an empty healthy task list", async () => {
  const ipc = new DesktopIpc();
  ipc.connect = async () => {};
  ipc.handle({
    type: "broadcast",
    method: "thread-stream-state-changed",
    version: 99,
    params: {
      hostId: "local",
      conversationId: "a",
      change: { type: "snapshot", conversationState: {} },
    },
  });
  await assert.rejects(ipc.snapshot("a"), /Unsupported/);
});
for (const version of [11, 13]) {
  test(`snapshot protocol ${version} preserves the live turn and negotiated version`, () => {
    const ipc = new DesktopIpc();
    ipc.handle({ type: "broadcast", method: "thread-stream-state-changed", version,
      sourceClientId: "owner", params: { hostId: "local", conversationId: "a",
        change: { type: "snapshot", conversationState: { id: "a", hostId: "local", threadSource: "user",
          turns: [], requests: [], turnHistory: { history: { entitiesByKey: {
            live: { turnId: "turn", status: "inProgress", turnStartedAtMs: 2 },
          } } },
        } },
      },
    });
    assert.equal(ipc.protocolError, null);
    const t = summarize(ipc.snapshots.get("a"));
    assert.equal(t.protocolVersion, version);
    assert.equal(t.turnId, "turn");
    assert.equal(t.active, true);
    assert.equal(t.local, true);
  });
}
test("a malformed supported snapshot cannot masquerade as an empty conversation", () => {
  const ipc = new DesktopIpc();
  ipc.handle({ type: "broadcast", method: "thread-stream-state-changed", version: 13,
    params: { hostId: "local", conversationId: "a", change: { type: "snapshot", conversationState: {} } },
  });
  assert.match(ipc.protocolError.message, /Invalid/);
  assert.equal(ipc.snapshots.size, 0);
});
test("top-level app-created local work is eligible while hosted and child tasks stay excluded", () => {
  const state = { id: "work", hostId: "local", threadSource: "agent_created_thread",
    workspaceKind: "projectless", turns: [], requests: [] };
  assert.equal(summarize({ state }).local, true);
  assert.equal(summarize({ state }).workspaceKind, "projectless");
  for (const change of [{ hostId: "cloud" }, { parentThreadId: "parent" }, { ephemeral: true },
    { sideConversation: true }, { threadSource: "unknown" }])
    assert.equal(summarize({ state: { ...state, ...change } }).local, false);
});
