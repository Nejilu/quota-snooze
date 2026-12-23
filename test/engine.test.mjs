import test from "node:test";
import assert from "node:assert/strict";
import { Engine, goalIdentity } from "../src/engine.mjs";
import { defaults, validateConfig, Store } from "../src/store.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function fixture({ goal = false } = {}) {
  let now = 1700000000000;
  const state = {
    version: 1,
    config: { ...defaults },
    enabled: true,
    paused: [],
    events: [],
  };
  const store = {
    state,
    async save() {},
    log(message) {
      state.events.push({ message });
    },
  };
  const t = {
    id: "t1",
    title: "Test",
    active: true,
    local: true,
    waiting: false,
    turnId: "turn1",
    turnStatus: "inProgress",
    goal: goal
      ? {
          createdAt: 1,
          updatedAt: 1,
          objective: "Finish",
          status: "active",
          tokensUsed: 42,
          tokenBudget: 1000,
        }
      : null,
  };
  const q = {
    five: { remaining: 5, resetsAt: now / 1000 + 100, duration: 300 },
    weekly: { remaining: 90, resetsAt: now / 1000 + 1000, duration: 10080 },
    allowed: true,
    accountId: "a",
    checkedAt: now,
  };
  const calls = [];
  const desktop = {
    async quotas() {
      q.checkedAt = now;
      return structuredClone(q);
    },
    async threads() {
      return [structuredClone(t)];
    },
    async inspect() {
      return structuredClone(t);
    },
    async pause() {
      calls.push("pause");
      t.active = false;
      t.turnStatus = "interrupted";
      if (t.goal) {
        t.goal.status = "paused";
        t.goal.updatedAt++;
      }
      return structuredClone(t);
    },
    async resume() {
      calls.push("resume");
      t.active = true;
      t.turnId = "turn2";
      if (t.goal) t.goal.status = "active";
    },
  };
  const engine = new Engine(store, desktop, { now: () => now });
  return {
    state,
    store,
    t,
    q,
    calls,
    desktop,
    engine,
    advance(ms) {
      now += ms;
    },
    reset(key = "five") {
      q[key].remaining = 100;
      q[key].resetsAt += key === "five" ? 18000 : 604800;
    },
  };
}

test("one-second server reset jitter does not count as a renewed quota window", async () => {
  const f = fixture();
  await f.engine.tick();
  f.q.five.remaining = 20;
  f.q.five.resetsAt += 1;
  f.advance(16000);
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  assert.equal(f.state.paused.length, 1);
  f.reset();
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause", "resume"]);
});

test("conversation disconnects leave fresh quota readings available and polling recovers", async () => {
  const f = fixture();
  const readThreads = f.desktop.threads;
  f.q.five.remaining = 90;
  await f.engine.tick();
  assert.equal(f.engine.view().active, 1);

  f.desktop.threads = async () => { throw Error("Desktop disconnected"); };
  f.q.five.remaining = 5;
  await f.engine.tick();
  const disconnected = f.engine.view();
  assert.equal(disconnected.quota.five.remaining, 5);
  assert.equal(disconnected.quotaError, null);
  assert.equal(disconnected.taskError, "Desktop disconnected");
  assert.deepEqual(disconnected.running, []);
  assert.deepEqual(f.calls, []);

  f.desktop.threads = readThreads;
  await f.engine.tick();
  assert.equal(f.engine.view().taskError, null);
  assert.deepEqual(f.calls, ["pause"]);
});

test("manual local pauses persist without automatic release and duplicate actions are serialized", async () => {
  const f = fixture();
  f.desktop.supportsManualControl = true;
  f.q.five.remaining = 95;
  await f.engine.tick();
  await Promise.all([f.engine.pauseThread(f.t.id), f.engine.pauseThread(f.t.id)]);
  assert.deepEqual(f.calls, ["pause"]);
  assert.equal(f.state.paused[0].manual, true);
  assert.equal(f.engine.view().active, 0);
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  await f.engine.resumeThread(f.t.id);
  assert.deepEqual(f.calls, ["pause", "resume"]);
  assert.equal(f.state.paused.length, 0);
  assert.equal(f.engine.view().active, 1);
});

test("manual continuation ignores thresholds but respects manual changes and unavailable integrations", async () => {
  const f = fixture();
  await assert.rejects(f.engine.pauseThread(f.t.id), /unavailable/);
  f.desktop.supportsManualControl = true;
  await f.engine.pauseThread(f.t.id);
  await f.engine.resumeThread(f.t.id);
  assert.equal(f.state.paused.length, 0);
  assert.deepEqual(f.calls, ["pause", "resume"]);
  f.calls.length = 0;
  f.t.active = true;
  await f.engine.pauseThread(f.t.id);
  f.t.turnId = "user-intervened";
  await assert.rejects(f.engine.resumeThread(f.t.id), /changed/);
  assert.equal(f.state.paused.length, 0);
  assert.equal(f.calls.includes("resume"), false);
});
test("ordinary task is stopped once, persists across restart, resumes only after observed reset", async () => {
  const f = fixture();
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  assert.equal(f.state.paused[0].phase, "paused");
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  f.advance(200000);
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"], "clock passing reset is insufficient");
  const restarted = new Engine(f.store, f.desktop);
  f.reset();
  await restarted.tick();
  assert.deepEqual(f.calls, ["pause", "resume"]);
  assert.equal(f.state.paused.length, 0);
});
test("weekly reserve prevents a 5 h reset from resuming work; both barriers must recover", async () => {
  const f = fixture({ goal: true });
  const identity = goalIdentity(f.t.goal);
  await f.engine.tick();
  assert.equal(f.t.goal.status, "paused");
  assert.equal(goalIdentity(f.t.goal), identity);
  assert.equal(f.t.goal.tokensUsed, 42);
  f.q.weekly.remaining = 4;
  f.reset();
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  assert.ok(f.state.paused[0].barriers.weekly);
  f.reset("weekly");
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause", "resume"]);
  assert.equal(goalIdentity(f.t.goal), identity);
});
test("manually edited goal or new user turn cancels ownership of the pause", async () => {
  for (const change of [
    (f) => (f.t.turnId = "human-turn"),
    (f) => (f.t.goal.objective = "Changed"),
    (f) => f.t.goal.updatedAt++,
  ]) {
    const f = fixture({ goal: true });
    await f.engine.tick();
    change(f);
    f.reset();
    await f.engine.tick();
    assert.deepEqual(f.calls, ["pause"]);
    assert.equal(f.state.paused.length, 0);
  }
});
test("goals already paused by the user and completed ordinary tasks are never acquired", async () => {
  const f = fixture({ goal: true });
  f.t.active = false;
  f.t.goal.status = "paused";
  await f.engine.tick();
  assert.deepEqual(f.calls, []);
  f.t.goal = null;
  f.t.turnStatus = "completed";
  await f.engine.tick();
  assert.deepEqual(f.calls, []);
});
test("quota failures cannot trigger resumption, even after expected reset time", async () => {
  const f = fixture();
  await f.engine.tick();
  f.advance(200000);
  f.desktop.quotas = async () => {
    throw Error("offline");
  };
  f.reset();
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  assert.match(f.engine.error, /offline/);
});
test("long quota outage pauses active work and waits for a successful quota read", async () => {
  const f = fixture();
  f.q.five.remaining = 90;
  await f.engine.tick();
  f.desktop.quotas = async () => {
    throw Error("offline");
  };
  f.advance(121000);
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  assert.ok(f.state.paused[0].barriers.unknown);
});
test("an account change prevents resumption", async () => {
  const f = fixture();
  await f.engine.tick();
  f.reset();
  f.q.accountId = "b";
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  assert.equal(f.state.paused[0].phase, "review");
});
test("uncertain resumption is not retried on the next cycle or restart", async () => {
  const f = fixture();
  await f.engine.tick();
  f.desktop.resume = async () => {
    f.calls.push("resume");
    throw Error("timeout after send");
  };
  f.reset();
  await f.engine.tick();
  await f.engine.tick();
  await new Engine(f.store, f.desktop).tick();
  assert.deepEqual(f.calls, ["pause", "resume"]);
  assert.equal(f.state.paused[0].phase, "review");
});
test("crash after writing resume intent does not cause a duplicate send", async () => {
  const f = fixture();
  await f.engine.tick();
  f.state.paused[0].phase = "resuming";
  f.reset();
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  assert.equal(f.state.paused[0].phase, "review");
});
test("pause acknowledged late is reconciled; a task that completed before pausing is not resumed", async () => {
  for (const completed of [true, false]) {
    const f = fixture();
    f.desktop.pause = async () => {
      f.t.active = false;
      f.t.turnStatus = completed ? "completed" : "interrupted";
      throw Error("connection lost");
    };
    await f.engine.tick();
    f.reset();
    await f.engine.tick();
    assert.equal(f.calls.includes("resume"), !completed);
  }
});
test("stopping monitoring leaves suspended tasks stopped; lowering reserve is an explicit release", async () => {
  const f = fixture();
  await f.engine.tick();
  await f.engine.enable(false);
  f.reset();
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause"]);
  await f.engine.enable(true);
  await f.engine.tick();
  assert.deepEqual(f.calls, ["pause", "resume"]);
  const g = fixture();
  await g.engine.tick();
  await g.engine.configure({ fiveReserve: 1, weeklyReserve: 10 });
  await g.engine.tick();
  assert.deepEqual(g.calls, ["pause", "resume"]);
});
test("overlapping polls cannot interrupt or resume the same thread twice", async () => {
  const f = fixture();
  await Promise.all([f.engine.tick(), f.engine.tick(), f.engine.tick()]);
  assert.deepEqual(f.calls, ["pause"]);
});
test("reserves reject malformed values including strings, NaN, missing and extra fields", () => {
  for (const c of [
    { fiveReserve: -1, weeklyReserve: 10 },
    { fiveReserve: 101, weeklyReserve: 10 },
    { fiveReserve: "10", weeklyReserve: 10 },
    { fiveReserve: NaN, weeklyReserve: 10 },
    { fiveReserve: 10 },
    { ...defaults, other: 1 },
    null,
  ])
    assert.throws(() => validateConfig(c));
  assert.deepEqual(validateConfig({ fiveReserve: 0, weeklyReserve: 100 }), {
    fiveReserve: 0,
    weeklyReserve: 100,
  });
});
test("atomic state file restores paused ownership and rejects corruption", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-snooze-"));
  try {
    const s = await new Store(dir).load();
    s.state.enabled = true;
    s.state.paused.push({ id: "owned" });
    await s.save();
    const restored = await new Store(dir).load();
    assert.equal(restored.state.enabled, true);
    assert.equal(restored.state.paused[0].id, "owned");
    await writeFile(path.join(dir, "state.json"), "{broken");
    await assert.rejects(new Store(dir).load(), /invalid/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
