import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClaudeDesktop } from "../src/claude.mjs";
import { CodexHookDesktop, codexEvents } from "../src/codex-hooks.mjs";
import { codexHookSettings } from "../scripts/codex-integration.mjs";
import { serve } from "../src/server.mjs";
import { offlineAntigravity } from "./helpers.mjs";
import { Engine } from "../src/engine.mjs";
import { runHook } from "../src/claude-hook.mjs";
import { writeFile } from "node:fs/promises";

test("Codex hook installation preserves existing hooks and is reversible", () => {
  const original = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "existing" }] }] } };
  const installed = codexHookSettings(original, { command: "guard" });
  assert.deepEqual(codexHookSettings(installed, { command: "guard" }), installed);
  assert.deepEqual(codexHookSettings(installed, { command: "guard", remove: true }), original);
});

function hookFixture() {
  let now = 1_000_000;
  const quota = { five: { remaining: 5, resetsAt: 2000 }, weekly: { remaining: 80, resetsAt: 10000 },
    checkedAt: now, allowed: true, accountId: "account" };
  const desktop = new CodexHookDesktop({ quotas: async () => ({ ...structuredClone(quota), checkedAt: now }),
    rpc: { async call(method) {
      if (method === "hooks/list") return { data: [{ hooks: codexEvents.map(eventName => ({
        eventName, command: "guard", enabled: true, trustStatus: "trusted",
      })) }] };
      return { thread: { originator: "Codex Desktop", threadSource: "user", cwd: "C:\\Work", name: "Test" } };
    } }, close() {},
  }, { command: "guard", now: () => now });
  const store = { state: { enabled: true, config: { fiveReserve: 10, weeklyReserve: 2 }, paused: [], events: [] },
    async save() {}, log(message) { this.state.events.push(message); } };
  desktop.bind(store);
  const engine = new Engine(store, desktop, { now: () => now });
  const send = async (event = "PreToolUse", extra = {}) => {
    const input = { sessionId: "desktop", turnId: "turn1", nonce: "n1", pid: 10, event, ...extra };
    await desktop.observe(input);
    await engine.tick();
    desktop.completeCheck(input.sessionId, input.nonce);
    return desktop.verdict(input.sessionId, input.nonce);
  };
  return { desktop, engine, store, quota, send, advance: ms => { now += ms; } };
}

test("disabling auto-resume holds through renewal; re-enabling releases the same action", async () => {
  const f = hookFixture();
  await f.send("PreModelRequest", { held: true });
  await f.engine.setAutoResume("codex-hook:desktop", false);
  f.quota.five = { remaining: 90, resetsAt: 4000 };
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "wait");
  assert.equal(f.engine.view().paused[0].canResume, true);
  assert.equal(f.engine.view().paused[0].phase, "paused");
  await f.engine.setAutoResume("codex-hook:desktop", true);
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "continue");
});

for (const error of ["Automatic resumption disabled. Cancel the waiting action in Codex to take over.", "The connected account has changed."]) {
  test(`a legacy review hold can be resumed explicitly: ${error}`, async () => {
    const f = hookFixture();
    await f.send("PreModelRequest", { held: true });
    Object.assign(f.store.state.paused[0], { phase: "review", error });
    f.quota.accountId = "new-account";
    f.quota.five = { remaining: 90, resetsAt: 4000 };
    f.advance(16000);
    assert.equal((await f.send("PreModelRequest", { held: true })).action, "wait");
    assert.equal(f.engine.view().paused[0].canResume, true);
    // The operator may have stopped monitoring while trying to recover.
    f.store.state.enabled = false;
    await f.engine.resumeThread("codex-hook:desktop");
    assert.equal(f.desktop.verdict("desktop", "n1").action, "continue");
    f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
    await f.engine.tick();
    assert.equal(f.store.state.paused.length, 0);
  });
}

test("a review pause cannot be resumed if the original hook stopped checking in", async () => {
  const f = hookFixture();
  await f.send("PreModelRequest", { held: true });
  Object.assign(f.store.state.paused[0], { phase: "review", error: "The connected account has changed." });
  f.quota.five.remaining = 90;
  f.advance(16000);
  await assert.rejects(f.engine.resumeThread("codex-hook:desktop"), /original waiting action/);
  assert.equal(f.store.state.paused[0].phase, "review");
});

test("switching Codex account re-evaluates an automatic hold using the new account's real quota", async () => {
  const f = hookFixture();
  await f.send("PreModelRequest", { held: true });
  assert.equal(f.store.state.paused[0].phase, "paused");
  f.quota.accountId = "new-account";
  f.quota.five = { remaining: 90, resetsAt: 1500 }; // Earlier reset than old account.
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "continue");
  assert.equal(f.store.state.paused[0].accountId, "new-account");
  assert.equal(f.store.state.paused[0].phase, "resuming");
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
});

test("a new account below threshold remains held until its own quota renews", async () => {
  const f = hookFixture();
  await f.send("PreModelRequest", { held: true });
  f.quota.accountId = "new-account";
  f.quota.five = { remaining: 1, resetsAt: 1500 };
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "wait");
  assert.equal(f.store.state.paused[0].barriers.five.resetsAt, 1500);
  f.quota.five = { remaining: 90, resetsAt: 19000 };
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "continue");
});

test("an account change never automatically releases a manual hold", async () => {
  const f = hookFixture();
  await f.send("PreModelRequest", { held: true });
  f.store.state.paused[0].manual = true;
  f.quota.accountId = "new-account";
  f.quota.five.remaining = 90;
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "wait");
  assert.equal(f.store.state.paused[0].phase, "review");
});

test("Stop is a synchronous quota gate, so completed responses cannot silently start another goal turn", async () => {
  const f = hookFixture();
  assert.equal((await f.send("Stop")).action, "wait");
  assert.equal(f.store.state.paused[0].phase, "pausing");
  assert.equal((await f.send("Stop", { held: true })).action, "wait");
  assert.equal(f.store.state.paused[0].phase, "paused");
  f.quota.five = { remaining: 90, resetsAt: 4000 };
  f.advance(16000);
  assert.equal((await f.send("Stop", { held: true })).action, "continue");
  assert.equal(f.store.state.paused[0].phase, "resuming");
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.equal((await f.desktop.inspect("codex-hook:desktop")).turnStatus, "completed");
});

test("a dropped first response never confirms a pause; a dead release never reports successful resumption", async () => {
  const f = hookFixture();
  await f.send();
  assert.equal(f.store.state.paused[0].phase, "pausing");
  await f.send("PreToolUse", { held: true });
  f.quota.five = { remaining: 95, resetsAt: 4000 };
  f.advance(16000);
  await f.send("PreToolUse", { held: true });
  assert.equal(f.store.state.paused[0].phase, "resuming");
  f.advance(31000);
  await f.engine.tick(); // No heartbeat and no acknowledgement.
  assert.equal(f.store.state.paused[0].phase, "review");
  assert.match(f.store.state.paused[0].error, /did not acknowledge/);
});

test("late hooks from a retired turn cannot replace the new turn or clear its holds", async () => {
  const f = hookFixture();
  await f.send("UserPromptSubmit");
  await f.send("UserPromptSubmit", { held: true });
  await f.send("UserPromptSubmit", { nonce: "new", turnId: "turn2", held: true, pid: 50 });
  const current = await f.desktop.inspect("codex-hook:desktop");
  assert.equal(current.turnId, "turn2");
  for (const event of ["PreToolUse", "PostToolUse", "Stop", "Interrupt"])
    assert.equal((await f.desktop.observe({ sessionId: "desktop", turnId: "turn1", nonce: "late-" + event, pid: 10, event })).action, "continue");
  assert.equal((await f.desktop.inspect(current.id)).turnId, "turn2");
  assert.equal(f.store.state.paused[0].turnId, "turn2");
});

test("same-turn parallel hook processes keep both waiting actions and the pause ownership", async () => {
  const f = hookFixture();
  await f.send("PreToolUse", { held: true });
  await f.send("PostToolUse", { nonce: "parallel", pid: 99, held: true });
  assert.equal(f.store.state.paused.length, 1);
  assert.equal((await f.desktop.inspect("codex-hook:desktop")).boundaries.size, 2);
  assert.equal(f.desktop.verdict("desktop", "n1").action, "wait");
  assert.equal(f.desktop.verdict("desktop", "parallel").action, "wait");
  assert.equal(f.store.state.events.some(e => /tracking removed/.test(e)), false);
});

test("a previous release receipt cannot confirm a second pause in the same turn", async () => {
  const f = hookFixture();
  await f.send("PreToolUse", { held: true });
  const firstId = f.store.state.paused[0].pauseId;
  f.quota.five = { remaining: 90, resetsAt: 4000 };
  f.advance(16000);
  await f.send("PreToolUse", { held: true });
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  await f.engine.tick();
  f.quota.five.remaining = 5;
  f.advance(16000);
  await f.send("Stop", { nonce: "stop", held: true });
  assert.notEqual(f.store.state.paused[0].pauseId, firstId);
  f.quota.five = { remaining: 90, resetsAt: 6000 };
  f.advance(16000);
  await f.send("Stop", { nonce: "stop", held: true });
  await f.engine.tick();
  assert.equal(f.store.state.paused[0].phase, "resuming");
});

test("an ordinary Stop receipt clears running activity even when no quota pause was necessary", async () => {
  const f = hookFixture();
  f.quota.five.remaining = 90;
  assert.equal((await f.send("Stop")).action, "continue");
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  await f.engine.tick();
  assert.equal(f.engine.view().active, 0);
  assert.equal(f.store.state.paused.length, 0);
});

test("a late receipt for an allowed parallel action cannot release a different held action", async () => {
  const f = hookFixture();
  f.quota.five.remaining = 90;
  await f.send("PreToolUse");
  f.quota.five.remaining = 5;
  f.advance(16000);
  await f.send("PreToolUse", { nonce: "held", held: true });
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  assert.equal(f.desktop.verdict("desktop", "held").action, "wait");
  assert.equal(f.store.state.paused[0].phase, "paused");
});

test("Codex client acknowledges a received hold and release without sending text or tool arguments", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codex-client-"));
  try {
    const file = path.join(dir, "control.json");
    await writeFile(file, JSON.stringify({ origin: "http://127.0.0.1:12345", token: "secret" }));
    const requests = [];
    await runHook({ session_id: "desktop", turn_id: "turn1", hook_event_name: "Stop", prompt: "private" }, file, {
      provider: "codex", pid: 100, sleep: async () => {}, fetcher: async (_, options) => {
        const data = JSON.parse(options.body);
        requests.push(data);
        return { ok: true, json: async () => ({ action: requests.length === 1 ? "wait" : "continue" }) };
      },
    });
    assert.equal(requests.length, 3);
    assert.equal(requests[0].held, false);
    assert.equal(requests[1].held, true);
    assert.equal(requests[2].released, true);
    assert.equal(requests.some(r => "prompt" in r || "tool_input" in r), false);
    const audit = await readFile(path.join(dir, "hooks.jsonl"), "utf8");
    assert.equal(audit.includes("private"), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("trusted Codex Desktop hooks hold and release the original turn through the local API", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-codex-hooks-"));
  let now = Date.now();
  let trusted = false;
  let remaining = 5;
  const desktop = new CodexHookDesktop({
    quotas: async () => ({
      five: { remaining, resetsAt: remaining === 5 ? 2000000000 : 2000018000 },
      weekly: { remaining: 80, resetsAt: 2100000000 },
      allowed: true, accountId: "account", checkedAt: now,
    }),
    rpc: {
      async call(method, params) {
        if (method === "hooks/list")
          return { data: [{ hooks: codexEvents.map(eventName => ({
            command: "guard", eventName, enabled: true, trustStatus: trusted ? "trusted" : "untrusted",
          })) }] };
        assert.equal(method, "thread/read");
        return { thread: { originator: params.threadId === "desktop" ? "Codex Desktop" : "CLI",
          cwd: "C:\\test", threadSource: "user", name: "Example" } };
      },
    },
    close() {},
  }, { command: "guard", now: () => now });
  const claude = new ClaudeDesktop({ sessions: async () => [], quota: async () => { throw Error("Offline"); } });
  const app = await serve({ port: 0, antigravity: offlineAntigravity(), dataDir: dir, desktop, claude });
  app.engine.now = () => now;
  try {
    await app.engine.tick();
    const start = app.origin + "/api/start";
    const state = await (await fetch(app.origin + "/api/state")).json();
    const post = async (url, token, body) => fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", ...token }, body: JSON.stringify(body),
    });
    const browser = { "X-Quota-Token": state.token };
    assert.equal((await post(start, browser, {})).status, 503);
    trusted = true;
    now += 16000;
    await app.engine.tick();
    assert.equal((await post(start, browser, {})).status, 200);

    const control = JSON.parse(await readFile(path.join(dir, "codex", "hook-control.json"), "utf8"));
    const token = { "X-Claude-Hook-Token": control.token };
    const send = async (sessionId, nonce, extra = {}) => {
      const result = await post(app.origin + "/api/codex/hook", token, {
        sessionId, nonce, event: "UserPromptSubmit", turnId: "original-turn", pid: 42, ...extra,
      });
      return (await result.json()).action;
    };
    assert.equal(await send("cli", "ignored"), "continue");
    assert.equal(await send("desktop", "pending"), "wait");
    assert.equal(app.engine.view().paused[0].turnId, "original-turn");
    assert.equal(app.engine.view().paused[0].phase, "pausing");
    assert.equal(await send("desktop", "pending", { held: true }), "wait");
    assert.equal(app.engine.view().paused[0].phase, "paused");

    remaining = 80;
    now += 16000;
    await app.engine.tick();
    assert.equal(await send("desktop", "pending"), "continue", JSON.stringify(app.engine.view().paused));
    assert.equal(app.engine.view().paused[0].phase, "resuming");
    await send("desktop", "pending", { released: true });
    await app.engine.tick();
    assert.equal(app.engine.view().paused.length, 0);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function modelFixture({ trusted = codexEvents, turns = [], goal = null } = {}) {
  let now = 1_000_000;
  const quota = { five: { remaining: 5, resetsAt: 2000 }, weekly: { remaining: 80, resetsAt: 10000 },
    allowed: true, accountId: "account" };
  const opened = [], notes = [];
  const desktop = new CodexHookDesktop({ quotas: async () => ({ ...structuredClone(quota), checkedAt: now }),
    rpc: { async call(method) {
      if (method === "hooks/list") return { data: [{ hooks: codexEvents.map(eventName => ({
        eventName, command: "guard", enabled: true, trustStatus: trusted.includes(eventName) ? "trusted" : "untrusted",
      })) }] };
      if (method === "thread/turns/list") return { data: turns };
      if (method === "thread/goal/get") return { goal };
      return { thread: { originator: "Codex Desktop", threadSource: "user", cwd: "C:/Work", name: "Test" } };
    } }, close() {},
  }, { command: "guard", now: () => now,
    notifier: { open: url => opened.push(url), notify: (title, body) => notes.push(body) } });
  const store = { state: { enabled: true, config: { fiveReserve: 10, weeklyReserve: 2 }, paused: [], events: [] },
    async save() {}, log(message) { this.state.events.push(message); } };
  desktop.bind(store);
  const engine = new Engine(store, desktop, { now: () => now });
  const send = async (event, extra = {}) => {
    const input = { sessionId: "desktop", turnId: "turn1", nonce: "n1", pid: 10, event, ...extra };
    await desktop.observe(input);
    await engine.tick();
    desktop.completeCheck(input.sessionId, input.nonce);
    return desktop.verdict(input.sessionId, input.nonce);
  };
  return { desktop, engine, store, quota, send, opened, notes, advance: ms => { now += ms; } };
}

test("PreModelRequest is installed and holds the model loop until quota renews", async () => {
  assert.ok(codexEvents.includes("PreModelRequest"));
  const settings = codexHookSettings({}, { command: "guard" });
  assert.equal(settings.hooks.PreModelRequest[0].hooks[0].timeout, 8 * 24 * 60 * 60);
  const f = modelFixture();
  assert.equal((await f.send("PreModelRequest")).action, "wait");
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "wait");
  assert.equal(f.store.state.paused[0].phase, "paused");
  f.quota.five = { remaining: 90, resetsAt: 4000 };
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "continue");
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
});

test("PreModelRequest without a turn ID is attributed to the session's current turn", async () => {
  const f = modelFixture();
  await f.send("UserPromptSubmit", { nonce: "prompt" });
  assert.equal((await f.send("PreModelRequest", { turnId: undefined, nonce: "model" })).action, "wait");
  assert.equal((await f.send("PreModelRequest", { turnId: undefined, nonce: "model", held: true })).action, "wait");
  assert.equal(f.store.state.paused[0].phase, "paused");
  assert.equal(f.store.state.paused[0].turnId, "turn1");
});

test("an unapproved PreModelRequest hook warns without disabling holds or resumption", async () => {
  const f = modelFixture({ trusted: codexEvents.filter(e => e !== "PreModelRequest") });
  assert.equal((await f.send("PreToolUse")).action, "wait");
  assert.equal(f.engine.taskError, null);
  assert.ok(f.store.state.events.some(e => /PreModelRequest hook/.test(e)));
});

test("a turn Codex ended on its usage limit is reopened with a notification at renewal", async () => {
  const turns = [{ id: "turn1", status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } }];
  const f = modelFixture({ turns, goal: { status: "usageLimited" } });
  await f.send("PreToolUse");
  await f.send("PreToolUse", { held: true });
  f.advance(31000);
  await f.engine.tick();
  assert.equal(f.store.state.paused[0].stalled, true);
  assert.match(f.store.state.paused[0].error, /usage limit/);
  assert.deepEqual(f.opened, []);
  f.quota.five = { remaining: 95, resetsAt: 4000 };
  f.advance(16000);
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.deepEqual(f.opened, ["codex://threads/desktop"]);
  assert.match(f.notes[0], /Resume goal/);
  // The orphaned hook is released, not kept waiting forever.
  assert.equal(f.desktop.verdict("desktop", "n1").action, "continue");
});

test("Codex unloading a stalled conversation (SessionEnd) keeps it for the reopen at renewal", async () => {
  const turns = [{ id: "turn1", status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } }];
  for (const detectedFirst of [true, false]) {
    const f = modelFixture({ turns, goal: { status: "usageLimited" } });
    await f.send("PreToolUse");
    await f.send("PreToolUse", { held: true });
    if (detectedFirst) { f.advance(31000); await f.engine.tick(); }
    await f.desktop.observe({ sessionId: "desktop", nonce: "end", pid: 11, event: "SessionEnd" });
    f.advance(31000);
    await f.engine.tick();
    assert.equal(f.store.state.paused.length, 1, "kept after SessionEnd");
    assert.equal(f.store.state.paused[0].stalled, true);
    f.quota.five = { remaining: 95, resetsAt: 4000 };
    f.advance(16000);
    await f.engine.tick();
    assert.equal(f.store.state.paused.length, 0);
    assert.deepEqual(f.opened, ["codex://threads/desktop"]);
  }
});

test("Interrupt, a resumed turn, or SessionEnd on a live turn still drop the record", async () => {
  const turns = [{ id: "turn1", status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } }];
  const interrupted = modelFixture({ turns });
  await interrupted.send("PreToolUse");
  await interrupted.send("PreToolUse", { held: true });
  await interrupted.desktop.observe({ sessionId: "desktop", nonce: "end", pid: 11, event: "Interrupt" });
  assert.equal(interrupted.store.state.paused.length, 0);

  const resumed = modelFixture({ turns });
  await resumed.send("PreToolUse");
  await resumed.send("PreToolUse", { held: true });
  await resumed.desktop.observe({ sessionId: "desktop", nonce: "end", pid: 11, event: "SessionEnd" });
  resumed.advance(31000);
  await resumed.send("PreModelRequest", { turnId: "turn2", nonce: "n2" });
  assert.ok(!resumed.store.state.paused.some(r => r.turnId === "turn1"));
  assert.deepEqual(resumed.opened, []);

  const live = modelFixture({ turns: [{ id: "turn1", status: "inProgress", error: null }] });
  await live.send("PreModelRequest");
  await live.send("PreModelRequest", { held: true });
  await live.desktop.observe({ sessionId: "desktop", nonce: "end", pid: 11, event: "SessionEnd" });
  assert.equal(live.store.state.paused.length, 0);
});

test("a live turn is never treated as stalled", async () => {
  const f = modelFixture({ turns: [{ id: "turn1", status: "inProgress", error: null }] });
  await f.send("PreModelRequest");
  await f.send("PreModelRequest", { held: true });
  f.advance(31000);
  await f.engine.tick();
  assert.equal(f.store.state.paused[0].stalled, undefined);
  assert.deepEqual(f.opened, []);
});

test("Codex forced Resume below the threshold covers later turns of that conversation only", async () => {
  const f = hookFixture();
  assert.equal((await f.send("PreModelRequest", { held: true })).action, "wait");
  await f.engine.resumeThread("codex-hook:desktop");
  assert.equal(f.desktop.verdict("desktop", "n1").action, "continue");
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.equal((await f.send("PreModelRequest", { nonce: "n2" })).action, "continue");
  assert.equal((await f.send("PreModelRequest", { nonce: "n3", turnId: "turn2" })).action, "continue");
  assert.equal((await f.send("PreModelRequest", { sessionId: "other", nonce: "o1", turnId: "other1" })).action, "wait");
  f.quota.weekly = { remaining: 1, resetsAt: 10000 }; // Another limit was not part of the choice.
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { nonce: "n4", turnId: "turn2" })).action, "wait");
});

test("a forced Resume does not carry over to another Codex account", async () => {
  const f = hookFixture();
  await f.send("PreModelRequest", { held: true });
  await f.engine.resumeThread("codex-hook:desktop");
  f.desktop.acknowledge({ sessionId: "desktop", turnId: "turn1", nonce: "n1" });
  await f.engine.tick();
  f.quota.accountId = "new-account";
  f.advance(16000);
  assert.equal((await f.send("PreModelRequest", { nonce: "n2" })).action, "wait");
});
