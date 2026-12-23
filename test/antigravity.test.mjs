import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AntigravityDesktop, antigravityHookSettings, antigravityHub, parseAntigravityQuota,
} from "../src/antigravity.mjs";
import { installAntigravityHooks } from "../scripts/antigravity-integration.mjs";
import { ClaudeDesktop } from "../src/claude.mjs";
import { Engine } from "../src/engine.mjs";
import { runHook } from "../src/claude-hook.mjs";
import { serve } from "../src/server.mjs";

const neon = "gemini-4-neon-high";
const opus = "claude-opus-5-5-high";
const lite = "gemini-3.5-flash-lite";

function userStatus() {
  return { userStatus: { email: "person@example.com", cascadeModelConfigData: { clientModelConfigs: [
    { modelId: neon, label: "Gemini 4 Neon (High)", quotaInfo: { remainingFraction: 1, resetTime: "2026-11-26T12:00:00Z" } },
    { modelId: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", quotaInfo: { remainingFraction: 1 } },
    { modelId: opus, label: "Claude Opus 5.5 (High)", quotaInfo: { remainingFraction: 1 } },
    { modelId: "mystery-model", label: "Mystery", quotaInfo: { remainingFraction: 1 } },
    { modelId: lite, label: "Gemini 3.5 Flash Lite" },
  ] } } };
}
// limits: { gemini: { five: [fraction, resetTime], weekly: [...] }, "3p": {...} }
function quotaSummary(limits) {
  const bucket = (group, window, [fraction, resetTime]) => ({ bucketId: group + "-" + window, window,
    ...(fraction ? { remainingFraction: fraction } : {}), ...(resetTime ? { resetTime } : {}) });
  return { response: { groups: [
    { displayName: "Gemini Models", description: "Models within this group: Gemini 4 Neon, Orchestrator (Neon)",
      buckets: [bucket("gemini", "weekly", limits.gemini.weekly), bucket("gemini", "5h", limits.gemini.five)] },
    { displayName: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5, GPT-OSS 120B",
      buckets: [bucket("3p", "weekly", limits["3p"].weekly), bucket("3p", "5h", limits["3p"].five)] },
  ] } };
}

function fixture({ installed = true } = {}) {
  let now = Date.parse("2026-11-26T08:00:00Z");
  const limits = {
    gemini: { five: [0.03, "2026-11-26T10:00:00Z"], weekly: [0.6, "2026-12-01T10:00:00Z"] },
    "3p": { five: [1], weekly: [1] },
  };
  const notes = [];
  const reads = [];
  const app = { running: true };
  const api = { async call(service, method) {
    if (!app.running) throw Error("Antigravity is not running.");
    if (method === "RetrieveUserQuotaSummary") reads.push(now);
    if (method === "GetUserStatus") return userStatus();
    if (method === "RetrieveUserQuotaSummary") return quotaSummary(limits);
    if (method === "GetConversation") return { annotations: { title: "Proof" }, state: { runState: "RUN_STATE_RUNNING" } };
    throw Error("Unexpected call " + method);
  } };
  const desktop = new AntigravityDesktop({ api, now: () => now, command: "guard",
    notifier: { open() {}, notify: (title, body) => notes.push(body) },
    readText: async () => JSON.stringify(installed ? antigravityHookSettings({}, { command: "guard" }) : {}) });
  const store = { state: { enabled: true, config: { fiveReserve: 5, weeklyReserve: 2 }, paused: [], events: [] },
    async save() {}, log(message) { this.state.events.push(message); } };
  desktop.bind(store);
  const engine = new Engine(store, desktop, { now: () => now });
  const send = async (event, extra = {}) => {
    const input = { sessionId: "conv-1", nonce: "n1", pid: 10, event, model: neon, ...extra };
    await desktop.observe(input);
    await engine.tick();
    desktop.completeCheck(input.sessionId, input.nonce);
    return desktop.verdict(input.sessionId, input.nonce).action;
  };
  const renew = () => { limits.gemini.five = [0.9, "2026-11-26T15:00:00Z"]; now += 301000; };
  return { desktop, engine, store, limits, notes, reads, app, send, renew, now: () => now, advance: ms => { now += ms; } };
}

test("Antigravity hook installation keeps other hooks, is idempotent and reversible", async () => {
  const other = { "lint-checker": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] } };
  const installed = antigravityHookSettings(other, { command: "guard" });
  assert.deepEqual(installed["lint-checker"], other["lint-checker"]);
  assert.equal(installed["quota-snooze"].PreInvocation[0].timeout, 8 * 24 * 60 * 60);
  assert.equal(installed["quota-snooze"].Stop[0].command, "guard");
  assert.deepEqual(antigravityHookSettings(installed, { command: "guard" }), installed);
  assert.deepEqual(antigravityHookSettings(installed, { command: "guard", remove: true }), other);

  const renamed = antigravityHookSettings({ ...other, ["quota-" + "guard"]: { Stop: [] } }, { command: "guard" });
  assert.deepEqual(renamed, installed, "the entry from before the rename is replaced");

  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-hooks-"));
  try {
    const file = path.join(dir, "hooks.json");
    await writeFile(file, "\uFEFF" + JSON.stringify(other));
    assert.equal(await installAntigravityHooks({ file, command: "guard" }), true);
    assert.equal(await installAntigravityHooks({ file, command: "guard" }), false);
    assert.equal(JSON.parse(await readFile(file, "utf8"))["quota-snooze"].Stop[0].command, "guard");
    assert.match(await readFile(file + ".quota-snooze-backup", "utf8"), /lint-checker/);
    await installAntigravityHooks({ file, command: "guard", remove: true });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), other);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Antigravity quota reads the Gemini group's 5-hour and weekly limits only", () => {
  const q = parseAntigravityQuota(userStatus(), quotaSummary({
    gemini: { five: [0.42, "2026-11-26T12:15:00Z"], weekly: [0, "2026-12-03T07:15:00Z"] },
    "3p": { five: [1], weekly: [1] },
  }), Date.parse("2026-11-26T08:00:00Z"));
  assert.deepEqual(Object.keys(q.groups), ["gemini"], "the Claude and GPT group is not monitored");
  assert.equal(q.groups.gemini.label, "Gemini Models");
  assert.equal(q.groups.gemini.five.remaining, 42);
  assert.equal(q.groups.gemini.five.resetsAt, Date.parse("2026-11-26T12:15:00Z") / 1000);
  assert.equal(q.groups.gemini.weekly.remaining, 0, "protojson omits a zero fraction");
  const full = parseAntigravityQuota(userStatus(), quotaSummary({ gemini: { five: [1], weekly: [1] }, "3p": { five: [1], weekly: [1] } }),
    Date.parse("2026-11-26T08:00:00Z"));
  assert.equal(full.groups.gemini.five.resetsAt, Date.parse("2026-11-26T13:00:00Z") / 1000, "a full bucket has no reset yet");
  assert.deepEqual(q.models, { [neon]: "gemini", "gemini-pro-orchestrator-neon": "gemini", "mystery-model": "*" });
  assert.equal(q.five.group, "gemini");
  assert.equal(q.weekly.remaining, 0);
  assert.equal(JSON.stringify(q).includes("person@example.com"), false);
  assert.throws(() => parseAntigravityQuota({}, {}), /Sign in/);
  assert.throws(() => parseAntigravityQuota(userStatus(), {}), /limits/);
});

test("the newest running Antigravity language server is used", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-hub-"));
  try {
    const hub = (pid, httpPort, lsVersion) => JSON.stringify({ pid, httpPort, httpsPort: 1, lsVersion, csrfToken: "csrf-token-" + pid });
    await writeFile(path.join(dir, "hub_1.json"), hub(1, 5001, "2.34.0"));
    await writeFile(path.join(dir, "hub_2.json"), hub(2, 5002, "2.35.2"));
    await writeFile(path.join(dir, "hub_3.json"), hub(3, 5003, "9.0.0"));
    await writeFile(path.join(dir, "hub_4.json"), "{broken");
    const found = await antigravityHub({ dir, alive: pid => pid !== 3 });
    assert.equal(found.httpPort, 5002);
    await assert.rejects(antigravityHub({ dir, alive: () => false }), /not running/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("PreInvocation holds a conversation whose model is low and releases the same turn at renewal", async () => {
  const f = fixture();
  assert.equal(await f.send("PreInvocation"), "wait");
  assert.equal(await f.send("PreInvocation", { held: true }), "wait");
  const record = f.store.state.paused[0];
  assert.equal(record.phase, "paused");
  assert.equal(record.model, neon);
  assert.equal(record.title, "Proof");
  assert.ok(record.barriers.five);

  f.advance(16000);
  assert.equal(await f.send("PreInvocation", { held: true }), "wait", "no release before renewal");
  f.renew();
  assert.equal(await f.send("PreInvocation", { held: true }), "continue");
  f.desktop.acknowledge({ sessionId: "conv-1", nonce: "n1" });
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.ok(f.store.state.events.some(e => /acknowledged by the Antigravity hook/.test(e)));
});

test("only Gemini conversations are held; Claude, GPT and models without quota never are", async () => {
  const f = fixture();
  f.limits["3p"] = { five: [0, "2026-11-26T10:00:00Z"], weekly: [0, "2026-12-01T10:00:00Z"] };
  assert.equal(await f.send("PreInvocation", { sessionId: "conv-2", model: lite }), "continue");
  assert.equal(await f.send("PreInvocation", { sessionId: "conv-3", nonce: "n3", model: opus }), "continue");
  assert.equal(await f.send("PreInvocation", { sessionId: "conv-4", nonce: "n4", model: "mystery-model" }), "wait",
    "a metered model of unknown group is checked against the Gemini limits");
  assert.deepEqual(f.store.state.paused.map(r => r.id), ["agy-conv-4"]);
});

test("the weekly limit of the group also holds, and only its renewal releases", async () => {
  const f = fixture();
  f.limits.gemini = { five: [0.8, "2026-11-26T10:00:00Z"], weekly: [0.01, "2026-12-01T10:00:00Z"] };
  assert.equal(await f.send("PreInvocation"), "wait");
  assert.equal(await f.send("PreInvocation", { held: true }), "wait");
  assert.deepEqual(Object.keys(f.store.state.paused[0].barriers), ["weekly"]);
  f.limits.gemini.five = [1, "2026-11-26T15:00:00Z"];
  f.advance(301000);
  assert.equal(await f.send("PreInvocation", { held: true }), "wait");
  f.limits.gemini.weekly = [1, "2026-12-08T10:00:00Z"];
  f.advance(301000);
  assert.equal(await f.send("PreInvocation", { held: true }), "continue");
});

test("an ordinary Stop ends the turn; the next call is a new turn", async () => {
  const f = fixture();
  await f.send("PreInvocation");
  await f.send("PreInvocation", { held: true });
  const turn = f.store.state.paused[0].turnId;
  await f.send("Stop", { nonce: "stop", quotaError: false });
  assert.equal(f.store.state.paused.length, 0);
  assert.ok(f.store.state.events.some(e => /turn ended; tracking removed/.test(e)));
  assert.equal(await f.send("PreInvocation", { nonce: "next" }), "wait");
  assert.notEqual(f.store.state.paused[0].turnId, turn);
});

test("a turn Antigravity stopped on a quota error is kept and announced at renewal", async () => {
  const f = fixture();
  await f.send("PreInvocation");
  await f.desktop.observe({ sessionId: "conv-1", nonce: "stop", pid: 10, event: "Stop", model: neon, quotaError: true });
  await f.engine.tick();
  const record = f.store.state.paused[0];
  assert.equal(record.stalled, true);
  assert.match(record.error, /usage limit/);
  f.renew();
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.match(f.notes[0], /continue.*Proof/);
});

test("missing Antigravity hooks are reported instead of silently not pausing", async () => {
  const f = fixture({ installed: false });
  await f.engine.tick();
  assert.match(f.engine.taskError, /antigravity:install/);
});

test("the Antigravity hook client forwards identifiers only and acknowledges releases", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-client-"));
  try {
    const file = path.join(dir, "control.json");
    await writeFile(file, JSON.stringify({ origin: "http://127.0.0.1:12345", token: "secret" }));
    const requests = [];
    await runHook({ conversationId: "conv-1", hookEventName: "Stop", modelName: neon, lastUserInput: "private prompt",
      transcriptPath: "C:/private/transcript.jsonl", terminationReason: "ERROR", error: "RESOURCE_EXHAUSTED: quota private" }, file, {
      provider: "antigravity", pid: 100, sleep: async () => {}, fetcher: async (url, options) => {
        requests.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({ action: requests.length === 1 ? "wait" : "continue" }) };
      },
    });
    assert.deepEqual(requests.map(r => r.path), Array(3).fill("/api/antigravity/hook"));
    assert.equal(requests[0].body.quotaError, true);
    assert.equal(requests[0].body.model, neon);
    assert.equal(requests[2].body.released, true);
    assert.equal(JSON.stringify(requests).includes("private"), false);
    assert.equal((await readFile(path.join(dir, "hooks.jsonl"), "utf8")).includes("private"), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Antigravity hooks hold and release through the local API", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-agy-"));
  const f = fixture();
  const claude = new ClaudeDesktop({ sessions: async () => [], quota: async () => { throw Error("Offline"); } });
  const codex = { label: "Codex", async quotas() { throw Error("Offline"); }, async threads() { return []; }, close() {} };
  const app = await serve({ port: 0, dataDir: dir, desktop: codex, claude, antigravity: f.desktop });
  app.antigravityEngine.now = f.now;
  try {
    const state = await (await fetch(app.origin + "/api/state?provider=antigravity")).json();
    assert.equal(state.providerLabel, "Antigravity");
    assert.deepEqual(state.quotaWindows, ["five", "weekly"]);
    const browser = { "Content-Type": "application/json", "X-Quota-Token": state.token };
    await app.antigravityEngine.configure({ fiveReserve: 5, weeklyReserve: 2 });
    assert.equal((await fetch(app.origin + "/api/start?provider=antigravity", { method: "POST", headers: browser, body: "{}" })).status, 200);
    const control = JSON.parse(await readFile(path.join(dir, "antigravity", "hook-control.json"), "utf8"));
    const send = async body => (await (await fetch(app.origin + "/api/antigravity/hook", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Claude-Hook-Token": control.token },
      body: JSON.stringify({ sessionId: "conv-1", nonce: "n1", pid: 7, event: "PreInvocation", model: neon, ...body }) })).json()).action;
    assert.equal(await send({}), "wait");
    assert.equal(await send({ held: true }), "wait");
    await app.antigravityEngine.tick();
    assert.equal(app.antigravityEngine.view().paused[0].phase, "paused");
    f.renew();
    await app.antigravityEngine.tick();
    assert.equal(await send({ held: true }), "continue");
    await send({ released: true });
    await app.antigravityEngine.tick();
    assert.equal(app.antigravityEngine.view().paused.length, 0);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Antigravity forced Resume continues below the threshold until renewal", async () => {
  const f = fixture();
  await f.send("PreInvocation");
  await f.send("PreInvocation", { held: true });
  await f.engine.resumeThread("agy-conv-1");
  assert.equal(await f.send("PreInvocation", { held: true }), "continue");
  f.desktop.acknowledge({ sessionId: "conv-1", nonce: "n1" });
  await f.engine.tick();
  assert.equal(f.store.state.paused.length, 0);
  assert.equal(await f.send("PreInvocation", { nonce: "n2" }), "continue", "not held again");
  assert.equal(await f.send("PreInvocation", { sessionId: "conv-9", nonce: "n9" }), "wait", "other conversations stay guarded");
  f.advance(16000);
  f.renew();
  await f.engine.tick();
  assert.equal(f.store.state.forced.length, 0);
});

test("Antigravity quota is read every 5 minutes when idle and faster near the threshold", async () => {
  const f = fixture();
  const during = async (minutes, busy) => {
    const before = f.reads.length;
    for (let i = 0; i < minutes * 4; i++) {
      f.advance(15000);
      if (busy) await f.send("PreInvocation", { nonce: busy + i }); else await f.engine.tick();
    }
    return f.reads.length - before;
  };
  f.limits.gemini.five = [0.9, "2026-11-26T13:00:00Z"];
  await f.engine.tick();
  assert.equal(await during(30, null), 6);
  f.store.state.enabled = false;
  assert.equal(await during(30, "off"), 6, "monitoring off");
  f.store.state.enabled = true;
  const far = await during(30, "far");
  assert.ok(far >= 9 && far <= 11, "far from the threshold: " + far);
  f.limits.gemini.five = [0.1, "2026-11-26T13:00:00Z"];
  await during(3, "x");
  const near = await during(8, "near");
  assert.ok(near >= 5 && near <= 8, "near the threshold: " + near);
});

test("a conversation started right after Antigravity opens is not held by the retry delay", async () => {
  const f = fixture();
  f.limits.gemini.five = [0.9, "2026-11-26T13:00:00Z"];
  f.app.running = false;
  for (let i = 0; i < 20; i++) { f.advance(15000); await f.engine.tick(); }
  assert.match(f.engine.view().quotaError, /not running/);
  f.app.running = true;
  assert.equal(await f.send("PreInvocation"), "continue");
  assert.equal(f.store.state.paused.length, 0);
});

test("Antigravity auto-resume can be disabled through a renewal, then enabled or resumed by hand", async () => {
  for (const byHand of [false, true]) {
    const f = fixture();
    await f.send("PreInvocation");
    await f.send("PreInvocation", { held: true });
    assert.equal(f.engine.view().paused[0].canSetAutoResume, true);
    await f.engine.setAutoResume("agy-conv-1", false);
    f.renew();
    assert.equal(await f.send("PreInvocation", { held: true }), "wait");
    assert.equal(f.engine.view().paused[0].canResume, true);
    if (byHand) await f.engine.resumeThread("agy-conv-1"); else await f.engine.setAutoResume("agy-conv-1", true);
    assert.equal(await f.send("PreInvocation", { held: true }), "continue");
    f.desktop.acknowledge({ sessionId: "conv-1", nonce: "n1" });
    await f.engine.tick();
    assert.equal(f.store.state.paused.length, 0);
  }
});
