import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClaudeDesktop, claudeSessions } from "../src/claude.mjs";
import { normalizeClaudeUsage } from "../src/claude-auth.mjs";
import { Engine } from "../src/engine.mjs";
import { serve } from "../src/server.mjs";
import { offlineAntigravity } from "./helpers.mjs";
import { hookSettings } from "../scripts/claude-integration.mjs";
import { runHook } from "../src/claude-hook.mjs";

const session = { id: "local_test", cliSessionId: "cli-test", title: "Hook test", accountId: "account" };
const event = (type, nonce = type) => ({ sessionId: session.cliSessionId, event: type, nonce, pid: 1234 });
function fixture() {
  let now = 1_000_000;
  let quota = { five: { remaining: 5, resetsAt: 2000 }, weekly: { remaining: 60, resetsAt: 10000 }, checkedAt: now, accountId: "account", allowed: true };
  const notes = [];
  const desktop = new ClaudeDesktop({ quota: async () => structuredClone(quota), sessions: async () => [session], now: () => now,
    notifier: { open() {}, notify: (_, body) => notes.push(body) } });
  const store = { state: { enabled: true, config: { fiveReserve: 10, weeklyReserve: 10 }, paused: [], events: [] }, async save() {}, log() {} };
  desktop.bind(store);
  const engine = new Engine(store, desktop, { now: () => now });
  return { desktop, store, engine, notes, set now(ms) { now = ms; }, advance(q) { now = q.checkedAt; quota = q; }, quota };
}

test("Claude quota normalization accepts an unopened window and rejects missing or invalid data", () => {
  const u = { five_hour: { utilization: 12.5, resets_at: "2026-11-17T15:00:00Z" }, seven_day: { utilization: 40, resets_at: "2026-11-23T15:00:00Z" } };
  assert.equal(normalizeClaudeUsage(u, "a").five.remaining, 87.5);
  // Between a reset and the next request the API returns no reset date.
  for (const idle of [null, { utilization: 0, resets_at: null }, { utilization: null, resets_at: null }]) {
    const q = normalizeClaudeUsage({ ...u, five_hour: idle }, "a", 1_000_000_000);
    assert.deepEqual(q.five, { remaining: 100, resetsAt: 1_018_000, duration: 300 });
  }
  assert.throws(() => normalizeClaudeUsage({ ...u, five_hour: { utilization: 97, resets_at: null } }, "a"));
  assert.throws(() => normalizeClaudeUsage({ seven_day: u.seven_day }, "a"));
  assert.throws(() => normalizeClaudeUsage({ five_hour: null, seven_day: null }, "a"));
  assert.throws(() => normalizeClaudeUsage({ ...u, seven_day: { ...u.seven_day, utilization: 120 } }, "a"));
});

test("Claude holds the original action, waits for verified reset and releases without a message", async () => {
  const f = fixture();
  await f.desktop.observe(event("UserPromptSubmit"));
  await f.engine.tick();
  assert.equal(f.store.state.paused[0].phase, "paused");
  assert.deepEqual(f.desktop.verdict(session.cliSessionId, "UserPromptSubmit"), { action: "wait" });
  f.advance({ ...f.quota, five: { remaining: 90, resetsAt: 2000 }, checkedAt: 1_070_000 });
  await f.desktop.observe(event("UserPromptSubmit"));
  await f.engine.tick(); // Quota increasing without a renewal must not release it.
  assert.equal(f.store.state.paused.length, 1);
  f.advance({ ...f.quota, five: { remaining: 90, resetsAt: 4000 }, checkedAt: 2_010_000 });
  await f.desktop.observe(event("UserPromptSubmit"));
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.deepEqual(f.desktop.verdict(session.cliSessionId, "UserPromptSubmit"), { action: "continue" });
  assert.equal((await f.desktop.inspect(session.id)).turnId, "UserPromptSubmit");
});

test("Claude requests pause during a response and confirms it at the next tool boundary", async () => {
  const f = fixture();
  f.store.state.enabled = false;
  await f.desktop.observe(event("UserPromptSubmit"));
  f.desktop.completeCheck(session.cliSessionId, "UserPromptSubmit");
  assert.equal(f.desktop.verdict(session.cliSessionId, "UserPromptSubmit").action, "continue");
  f.store.state.enabled = true;
  await f.engine.tick();
  assert.equal(f.store.state.paused[0].phase, "pausing");
  assert.match(f.store.state.paused[0].error, /next action boundary/);
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  assert.equal(f.store.state.paused[0].phase, "paused");
  assert.equal(f.desktop.verdict(session.cliSessionId, "PreToolUse").action, "wait");
});

test("Claude reattaches a held prompt after guard restart without sending or replaying it", async () => {
  const f = fixture();
  await f.desktop.observe(event("UserPromptSubmit"));
  await f.engine.tick();
  const restored = new ClaudeDesktop({ quota: async () => f.quota, sessions: async () => [session] });
  restored.bind(f.store);
  await restored.observe(event("UserPromptSubmit"));
  assert.equal((await restored.inspect(session.id)).turnId, f.store.state.paused[0].turnId);
  assert.equal(restored.verdict(session.cliSessionId, "UserPromptSubmit").action, "wait");
  const previousTurn = f.store.state.paused[0].turnId;
  f.store.state.paused[0].phase = "review";
  await restored.observe(event("Stop"));
  assert.notEqual((await restored.inspect(session.id)).turnId, previousTurn);
  assert.equal(f.store.state.paused.length, 0);
});

test("Claude ignores unknown sessions and refuses to resume a disconnected action", async () => {
  const f = fixture();
  assert.equal((await f.desktop.observe({ ...event("PreToolUse"), sessionId: "not-desktop" })).action, "continue");
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  f.advance({ ...f.quota, checkedAt: 1_020_000 });
  await assert.rejects(f.desktop.resume(await f.desktop.inspect(session.id)), /unavailable/);
});

test("hook installer preserves other hooks and settings, is repeatable and reversible", () => {
  const original = { model: "sonnet", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "other" }] }] } };
  const installed = hookSettings(original);
  assert.deepEqual(hookSettings(installed), installed);
  assert.deepEqual(hookSettings(installed, { remove: true }), original);
  assert.equal(installed.hooks.PreToolUse[1].hooks[0].onFailure, "block");
});

test("hook sends identifiers only, waits silently, survives an outage and releases", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-hook-"));
  try {
    const file = path.join(dir, "control.json");
    await writeFile(file, JSON.stringify({ origin: "http://127.0.0.1:47831", token: "test" }));
    let calls = 0, sleeps = 0;
    await runHook({ session_id: "s", hook_event_name: "PreToolUse", prompt: "private", tool_input: { secret: "private" } }, file, {
      desktop: true, pid: 1234, sleep: async () => { sleeps++; },
      fetcher: async (_, options) => {
        const data = JSON.parse(options.body);
        assert.deepEqual(Object.keys(data).sort(), ["event", "nonce", "pid", "sessionId"]);
        if (++calls === 2) throw Error("offline");
        return { ok: true, json: async () => ({ action: calls === 1 ? "wait" : "continue" }) };
      },
    });
    assert.equal(calls, 3);
    assert.equal(sleeps, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an explicit shutdown releases a held hook without a working server", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-hook-shutdown-"));
  try {
    const file = path.join(dir, "control.json");
    const control = { origin: "http://127.0.0.1:47831", token: "test" };
    await writeFile(file, JSON.stringify(control));
    let calls = 0;
    await runHook({ session_id: "s", hook_event_name: "PreToolUse" }, file, {
      desktop: true,
      sleep: async () => writeFile(file, JSON.stringify({ ...control, stopped: true })),
      fetcher: async () => {
        calls++;
        return { ok: true, json: async () => ({ action: "wait" }) };
      },
    });
    assert.equal(calls, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("providers have independent settings, enable states and protected hook authentication", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-providers-"));
  const f = fixture();
  const codex = { quotas: async () => f.quota, threads: async () => [], close() {} };
  const app = await serve({ port: 0, antigravity: offlineAntigravity(), dataDir: dir, desktop: codex, claude: f.desktop });
  try {
    const state = await (await fetch(app.origin + "/api/state")).json();
    const post = (route, body = {}, headers = {}) => fetch(app.origin + route, { method: "POST", headers: { "Content-Type": "application/json", "X-Quota-Token": state.token, ...headers }, body: JSON.stringify(body) });
    assert.equal((await post("/api/config?provider=claude", { fiveReserve: 20, weeklyReserve: 30 })).status, 200);
    await post("/api/start?provider=claude");
    assert.equal(app.engine.view().enabled, false);
    assert.equal(app.engine.view().config.fiveReserve, 10);
    assert.equal(app.claudeEngine.view().enabled, true);
    assert.equal(app.claudeEngine.view().config.fiveReserve, 20);
    assert.equal((await post("/api/start?provider=unknown")).status, 400);
    assert.equal((await post("/api/claude/hook", event("PreToolUse"))).status, 403);
    const control = JSON.parse(await readFile(path.join(dir, "claude", "hook-control.json"), "utf8"));
    assert.equal((await post("/api/claude/hook", event("PreToolUse"), { "X-Claude-Hook-Token": control.token, Origin: app.origin })).status, 403);
    const result = await post("/api/claude/hook", event("PreToolUse"), { "X-Claude-Hook-Token": control.token });
    assert.equal((await result.json()).action, "wait");
    assert.equal((await post("/api/start")).status, 200);
    const closed = new Promise(resolve => app.server.once("close", resolve));
    const shutdown = await post("/api/shutdown");
    assert.equal(shutdown.status, 200);
    assert.deepEqual(await shutdown.json(), { ok: true });
    await closed;
    await assert.rejects(fetch(app.origin + "/api/state"));
    for (const file of ["state.json", path.join("claude", "state.json")]) {
      const persisted = JSON.parse(await readFile(path.join(dir, file), "utf8"));
      assert.equal(persisted.enabled, false);
      assert.deepEqual(persisted.paused, []);
    }
    const stopped = JSON.parse(await readFile(path.join(dir, "claude", "hook-control.json"), "utf8"));
    assert.equal(stopped.stopped, true);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a slow quota request acknowledges the hook hold before it finishes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-slow-hook-"));
  const f = fixture();
  let release;
  const pendingQuota = new Promise(resolve => { release = resolve; });
  const claude = new ClaudeDesktop({ quota: () => pendingQuota, sessions: async () => [session] });
  const app = await serve({ port: 0, antigravity: offlineAntigravity(), dataDir: dir, claude,
    desktop: { quotas: async () => f.quota, threads: async () => [], close() {} } });
  try {
    app.claudeEngine.store.state.enabled = true;
    const control = JSON.parse(await readFile(path.join(dir, "claude", "hook-control.json"), "utf8"));
    const start = Date.now();
    const response = await fetch(app.origin + "/api/claude/hook", {
      method: "POST", headers: { "X-Claude-Hook-Token": control.token }, body: JSON.stringify(event("PreToolUse")),
    });
    assert.equal((await response.json()).action, "wait");
    assert.ok(Date.now() - start < 3000);
    release(f.quota);
    await app.claudeEngine.tick();
    await app.claudeEngine.tick();
    assert.equal(app.claudeEngine.view().paused[0].phase, "paused");
  } finally { release(f.quota); await app.close(); await rm(dir, { recursive: true, force: true }); }
});

// Replays 2026-12-22: 26% at 19:26, 16% at 19:31, 3% at 19:36 with a 10% threshold.
test("heavy use near the threshold is read often enough to hold before it is overshot", async () => {
  const start = 1_000_000_000, end = start / 1000 + 9000;
  let now = start, calls = 0;
  const remaining = () => Math.max(0, 26 - (now - start) / 60000 * 2.6);
  const desktop = new ClaudeDesktop({ now: () => now, sessions: async () => [session], quota: async () => {
    calls++;
    return { five: { remaining: remaining(), resetsAt: end }, weekly: { remaining: 74, resetsAt: end + 500000 }, checkedAt: now, accountId: "account", allowed: true };
  } });
  const store = { state: { enabled: true, config: { fiveReserve: 10, weeklyReserve: 18 }, paused: [], events: [] }, async save() {}, log() {} };
  desktop.bind(store);
  const engine = new Engine(store, desktop, { now: () => now });
  for (let n = 0; n < 60 && !store.state.paused.length; n++) {
    await desktop.observe(event("PreToolUse", "n" + n));
    await engine.tick();
    desktop.completeCheck(session.cliSessionId, "n" + n);
    if (!store.state.paused.length) desktop.verdict(session.cliSessionId, "n" + n);
    now += 15000;
  }
  assert.equal(store.state.paused[0]?.phase, "paused");
  assert.ok(remaining() > 6.5, "held at " + remaining() + "%");
  assert.ok(calls <= 8, calls + " readings");
});

test("Claude reads slowly when idle or already held, within the endpoint allowance, and at renewal", async () => {
  const f = fixture(), t = 1_000_000_000;
  const q = (five, weekly = 80) => ({ checkedAt: t, five: { remaining: five, resetsAt: t / 1000 + 9000 }, weekly: { remaining: weekly, resetsAt: t / 1000 + 90000 } });
  assert.equal(f.desktop.pace.delay(q(12)), 300000, "idle");
  f.desktop.pace.lastActivity = t + 1;
  assert.equal(f.desktop.pace.delay(q(90)), 180000);
  assert.equal(f.desktop.pace.delay(q(12)), 60000);
  assert.equal(f.desktop.pace.delay(q(90, 10.2)), 60000, "weekly threshold");
  assert.equal(f.desktop.pace.delay(q(5)), 300000, "already below the threshold");
  f.desktop.pace.attempts = Array(8).fill(t - 1000);
  assert.equal(f.desktop.pace.delay(q(12)), 120000, "burst spent");
  const soon = q(5); soon.five.resetsAt = t / 1000 + 40;
  assert.equal(f.desktop.pace.delay(soon), 45000, "just after the renewal");
  soon.five.resetsAt = t / 1000 - 1;
  assert.equal(f.desktop.pace.delay(soon), 60000, "server still shows the old window");
  f.store.state.enabled = false; f.desktop.pace.attempts = [];
  assert.equal(f.desktop.pace.delay(q(12)), 300000, "monitoring stopped");
});

test("closing Claude during a hold announces the conversation at renewal instead of blocking it", async () => {
  for (const ended of [true, false]) { // With and without a SessionEnd from the closing app.
    const f = fixture();
    await f.desktop.observe(event("PreToolUse"));
    await f.engine.tick();
    if (ended) await f.desktop.observe(event("SessionEnd"));
    assert.equal(f.store.state.paused[0].phase, "paused");
    const renewed = { ...f.quota, five: { remaining: 100, resetsAt: 20000 }, checkedAt: 2_010_000 };
    f.advance(renewed);
    await f.engine.tick();
    assert.equal(f.store.state.paused.length, 1, "grace period for hooks to report again");
    assert.deepEqual(f.notes, []);
    f.now = 2_075_000;
    await f.engine.tick();
    assert.equal(f.store.state.paused.length, 0);
    assert.match(f.notes[0], /continue.*Hook test/);
  }
});

test("a waiting hook that reports again within the grace period is still released", async () => {
  const f = fixture();
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  f.advance({ ...f.quota, five: { remaining: 100, resetsAt: 20000 }, checkedAt: 2_010_000 });
  await f.engine.tick(); // The computer just woke up: the hook has not polled yet.
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.equal(f.desktop.verdict(session.cliSessionId, "PreToolUse").action, "continue");
  assert.deepEqual(f.notes, []);
});

test("a conversation reopened after a lost hold is never blocked by its old record", async () => {
  for (const type of ["UserPromptSubmit", "PreToolUse"]) for (const phase of ["review", "paused"]) {
    const f = fixture();
    await f.desktop.observe(event("PreToolUse", "old"));
    await f.engine.tick();
    f.store.state.paused[0].phase = phase;
    f.advance({ ...f.quota, five: { remaining: 95, resetsAt: 20000 }, checkedAt: 2_010_000 });
    await f.desktop.observe({ ...event(type, "new"), pid: 9999 });
    await f.engine.tick();
    f.desktop.completeCheck(session.cliSessionId, "new");
    assert.equal(f.desktop.verdict(session.cliSessionId, "new").action, "continue", type + " " + phase);
    assert.equal(f.store.state.paused.length, 0);
  }
});

test("a pause still waiting for a boundary is dropped when quota renews", async () => {
  const f = fixture();
  f.store.state.enabled = false;
  await f.desktop.observe(event("UserPromptSubmit"));
  f.desktop.completeCheck(session.cliSessionId, "UserPromptSubmit");
  f.desktop.verdict(session.cliSessionId, "UserPromptSubmit");
  f.store.state.enabled = true;
  await f.engine.tick(); // The user interrupted the reply: Claude fires no hook for that.
  assert.equal(f.store.state.paused[0].phase, "pausing");
  f.advance({ ...f.quota, five: { remaining: 100, resetsAt: 20000 }, checkedAt: 2_010_000 });
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
});

const healthy = f => f.advance({ ...f.quota, five: { remaining: 90, resetsAt: 9000 }, checkedAt: 1_010_000 });

test("Claude manual pause holds with plenty of quota and only Resume releases it", async () => {
  for (const enabled of [true, false]) {
    const f = fixture();
    healthy(f);
    f.store.state.enabled = enabled;
    await f.desktop.observe(event("UserPromptSubmit"));
    await f.engine.tick();
    f.desktop.completeCheck(session.cliSessionId, "UserPromptSubmit");
    assert.equal(f.desktop.verdict(session.cliSessionId, "UserPromptSubmit").action, "continue");
    assert.equal(f.engine.view().manualControl, true);
    await f.engine.pauseThread(session.id); // Mid-response: nothing is waiting yet.
    assert.equal(f.store.state.paused[0].phase, "pausing");
    await f.desktop.observe(event("PreToolUse"));
    await f.engine.tick();
    f.desktop.completeCheck(session.cliSessionId, "PreToolUse");
    assert.equal(f.engine.view().paused[0].canResume, true, "monitoring " + enabled);
    assert.equal(f.engine.view().paused[0].canSetAutoResume, false);
    f.advance({ ...f.quota, five: { remaining: 100, resetsAt: 30000 }, checkedAt: 1_015_000 });
    await f.desktop.observe(event("PreToolUse"));
    await f.engine.tick(); // A renewal never releases a manual hold.
    assert.equal(f.desktop.verdict(session.cliSessionId, "PreToolUse").action, "wait");
    await f.engine.resumeThread(session.id);
    assert.equal(f.store.state.paused.length, 0);
    assert.equal(f.desktop.verdict(session.cliSessionId, "PreToolUse").action, "continue");
  }
});

test("Claude auto-resume can be disabled through a renewal and enabled again", async () => {
  const f = fixture();
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  f.desktop.completeCheck(session.cliSessionId, "PreToolUse");
  assert.equal(f.engine.view().paused[0].canSetAutoResume, true);
  await f.engine.setAutoResume(session.id, false);
  f.advance({ ...f.quota, five: { remaining: 90, resetsAt: 4000 }, checkedAt: 2_010_000 });
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  assert.equal(f.desktop.verdict(session.cliSessionId, "PreToolUse").action, "wait");
  assert.equal(f.engine.view().paused[0].canResume, true);
  await f.engine.setAutoResume(session.id, true);
  await f.engine.tick();
  assert.equal(f.desktop.verdict(session.cliSessionId, "PreToolUse").action, "continue");
});

test("Claude quota pause: Resume works with monitoring off and an unreadable quota", async () => {
  const f = fixture();
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  f.desktop.completeCheck(session.cliSessionId, "PreToolUse");
  f.store.state.enabled = false;
  f.desktop.quotas = async () => { throw Error("HTTP 429"); }; // An unreadable quota must not matter.
  await f.engine.resumeThread(session.id);
  assert.equal(f.desktop.verdict(session.cliSessionId, "PreToolUse").action, "continue");
});

test("the end of the main response does not release held background agents", async () => {
  const f = fixture();
  healthy(f);
  await f.desktop.observe(event("PreToolUse", "agent"));
  await f.engine.tick();
  await f.engine.pauseThread(session.id);
  f.desktop.completeCheck(session.cliSessionId, "agent");
  await f.desktop.observe(event("Stop"));
  assert.equal(f.store.state.paused[0].phase, "paused");
  assert.equal(f.desktop.verdict(session.cliSessionId, "agent").action, "wait");
  await f.engine.resumeThread(session.id);
  assert.equal(f.desktop.verdict(session.cliSessionId, "agent").action, "continue");
});

test("Resume on a manual hold whose action is gone clears it instead of blocking the conversation", async () => {
  const f = fixture();
  healthy(f);
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  await f.engine.pauseThread(session.id);
  f.now = 1_060_000; // Claude was killed: no SessionEnd, and the hook stopped checking in.
  await assert.rejects(f.engine.resumeThread(session.id), /hold was removed/);
  assert.equal(f.store.state.paused.length, 0);
});

test("a conversation reopened after a lost manual hold runs, even with monitoring off", async () => {
  const f = fixture();
  healthy(f);
  f.store.state.enabled = false;
  await f.desktop.observe(event("PreToolUse"));
  await f.engine.tick();
  await f.engine.pauseThread(session.id);
  f.now = 1_060_000;
  await f.desktop.observe({ ...event("UserPromptSubmit"), pid: 5678 });
  await f.engine.tick();
  f.desktop.completeCheck(session.cliSessionId, "UserPromptSubmit");
  assert.equal(f.store.state.paused.length, 0);
  assert.equal(f.desktop.verdict(session.cliSessionId, "UserPromptSubmit").action, "continue");
});

test("Claude forced Resume keeps running below the threshold until renewal, Pause or an empty quota", async () => {
  const f = fixture();
  const act = async (nonce) => {
    await f.desktop.observe(event("PreToolUse", nonce));
    await f.engine.tick();
    f.desktop.completeCheck(session.cliSessionId, nonce);
    return f.desktop.verdict(session.cliSessionId, nonce).action;
  };
  const read = (remaining, resetsAt, checkedAt) => f.advance({ ...f.quota, five: { remaining, resetsAt }, checkedAt });
  assert.equal(await act("a"), "wait");
  await f.engine.resumeThread(session.id);
  assert.equal(f.desktop.verdict(session.cliSessionId, "a").action, "continue");
  read(3, 2000, 1_400_000);
  assert.equal(await act("b"), "continue", "not held again below the threshold");
  await f.engine.pauseThread(session.id); // Pause takes the permission back.
  assert.equal(await act("c"), "wait");
  await f.engine.resumeThread(session.id);
  assert.equal(await act("d"), "continue");
  read(0, 2000, 1_800_000);
  assert.equal(await act("e"), "wait", "an empty quota holds, so the turn can continue at renewal");
  read(90, 20000, 2_400_000);
  assert.equal(await act("e"), "continue");
  assert.equal(f.store.state.forced.length, 0);
  read(5, 20000, 2_800_000);
  assert.equal(await act("f"), "wait", "the next window is guarded again");
});

test("without Claude Desktop the panel asks to sign in instead of showing a file error", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-no-claude-"));
  try {
    await assert.rejects(claudeSessions(dir), { message: "Sign in to Claude Desktop first." });
    await writeFile(path.join(dir, "config.json"), "{}");
    await assert.rejects(claudeSessions(dir), { message: "Sign in to Claude Desktop first." });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
