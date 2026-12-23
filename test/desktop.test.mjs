import test from "node:test";
import assert from "node:assert/strict";
import { Desktop } from "../src/desktop.mjs";

function fixture() {
  const desktop = new Desktop();
  const calls = [];
  desktop.rpc = {
    async call(method, params) {
      calls.push({ method, params });
      return { goal: { status: params.status } };
    },
  };
  desktop.ipc = {
    async request(method, params) {
      calls.push({ method, params });
      return { result: { turn: { id: "resumed" } } };
    },
  };
  const thread = { id: "test", owner: "desktop", local: true, active: false, waiting: false };
  return { desktop, calls, thread };
}

test("goal resumption preserves the native goal and adds no user message", async () => {
  const { desktop, calls, thread } = fixture();
  await desktop.resume(thread, { goal: true });
  assert.deepEqual(calls[0], {
    method: "thread/goal/set",
    params: { threadId: "test", status: "active", origin: "automatic" },
  });
  const request = calls[1].params.turnStart.request;
  assert.deepEqual(request, { threadId: "test", input: [] });
  assert.equal(calls[1].method, "thread-follower-start-turn");
});

test("ordinary tasks resume silently in the same thread without user input", async () => {
  const { desktop, calls, thread } = fixture();
  await desktop.resume(thread, { goal: false });
  assert.equal(calls.length, 1);
  const request = calls[0].params.turnStart.request;
  assert.deepEqual(request, { threadId: thread.id, input: [] });
});

test("failed silent goal continuation restores the paused goal state", async () => {
  const { desktop, calls, thread } = fixture();
  desktop.ipc.request = async () => {
    throw Error("owner unavailable");
  };
  await assert.rejects(desktop.resume(thread, { goal: true }), /owner unavailable/);
  assert.deepEqual(calls.map((call) => call.params.status), ["active", "paused"]);
});
test("protocol 13 interruption targets the inspected turn using request version 4", async () => {
  const { desktop, thread } = fixture();
  const active = { ...thread, active: true, turnId: "current", protocolVersion: 13 };
  let inspected = 0;
  desktop.inspect = async () => ({ ...active, active: inspected++ === 0 });
  desktop.ipc.request = async (method, params, version, options) => {
    assert.equal(method, "thread-follower-interrupt-turn");
    assert.deepEqual(params, { conversationId: thread.id, mode: "system", expectedTurnId: "current" });
    assert.equal(version, 4);
    assert.equal(options.targetClientId, "desktop");
    return { ok: true, interruptedTurnId: "current" };
  };
  assert.equal((await desktop.pause(active)).active, false);
});
