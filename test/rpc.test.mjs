import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { CodexRpc } from "../src/rpc.mjs";
import { CodexHookDesktop } from "../src/codex-hooks.mjs";

function fixture(handler = async () => ({ ok: true })) {
  let revision = "account-a", spawned = 0;
  let binary = "test-codex.exe", now = 1000000;
  const calls = [], children = [];
  const rpc = new CodexRpc({ findBinary: async () => binary, revision: async () => revision, now: () => now,
    spawnProcess() {
      const process = new EventEmitter();
      const generation = ++spawned;
      process.stdout = new PassThrough();
      process.stderr = new PassThrough();
      process.kill = () => { process.killed = true; process.emit("exit", 0); };
      process.stdin = new Writable({ write(chunk, _, done) {
        const request = JSON.parse(String(chunk));
        calls.push({ generation, method: request.method });
        if (request.id != null) {
          Promise.resolve().then(() => handler(request.method, generation)).then(
            result => process.stdout.write(JSON.stringify({ id: request.id, result }) + "\n"),
            error => process.stdout.write(JSON.stringify({ id: request.id, error: { message: error.message } }) + "\n"));
        }
        done();
      } });
      children.push(process);
      return process;
    },
  });
  return { rpc, calls, children, change: value => { revision = value; }, count: () => spawned,
    update: value => { binary = value; }, advance: ms => { now += ms; } };
}

test("a Desktop update reloads the reader when the registered binary changes", async () => {
  const f = fixture();
  try {
    await f.rpc.call("account/read");
    f.update("updated-codex.exe");
    await f.rpc.call("account/read");
    assert.equal(f.count(), 1); // Avoid a package lookup on every hook heartbeat.
    f.advance(60001);
    await f.rpc.call("account/read");
    assert.equal(f.rpc.binary, "updated-codex.exe");
    assert.equal(f.count(), 2);
  } finally { f.rpc.close(); }
});

test("an unchanged sign-in reuses the reader; an account change reloads it before any read", async () => {
  const f = fixture(async (_, generation) => ({ account: generation }));
  try {
    assert.equal((await f.rpc.call("account/rateLimits/read")).account, 1);
    assert.equal((await f.rpc.call("account/rateLimits/read")).account, 1);
    f.change("account-b");
    assert.equal((await f.rpc.call("account/rateLimits/read")).account, 2);
    assert.equal(f.count(), 2);
    assert.equal(f.children[0].killed, true);
  } finally { f.rpc.close(); }
});

test("concurrent requests wait for initialization and share one reader", async () => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  let initialized = false;
  const f = fixture(async method => {
    if (method === "initialize") { started(); await new Promise(resolve => { release = resolve; }); initialized = true; }
    else assert.equal(initialized, true);
    return {};
  });
  try {
    const first = f.rpc.call("account/read");
    await ready;
    const second = f.rpc.call("hooks/list");
    assert.equal(f.calls.length, 1);
    release();
    await Promise.all([first, second]);
    assert.equal(f.count(), 1);
  } finally { release?.(); f.rpc.close(); }
});

test("a revoked in-memory token reloads once without refreshing or writing credentials", async () => {
  const f = fixture(async (method, generation) => {
    if (method === "account/rateLimits/read" && generation === 1) throw Error("401 Unauthorized token_revoked");
    return { connected: true };
  });
  try {
    assert.equal((await f.rpc.call("account/rateLimits/read")).connected, true);
    assert.equal(f.count(), 2);
    assert.equal(f.calls.some(c => /login|logout|refresh/i.test(c.method)), false);
  } finally { f.rpc.close(); }
});

test("persistent authentication failure stops after one retry and exposes a short actionable error", async () => {
  const f = fixture(async method => {
    if (method !== "initialize") throw Error('HTTP 401 token_revoked body={"private":"server details"}');
    return {};
  });
  try {
    await assert.rejects(f.rpc.call("account/rateLimits/read"), error => {
      assert.equal(error.code, "CODEX_SIGN_IN_REQUIRED");
      assert.match(error.message, /Sign in.*Codex/);
      assert.equal(error.message.includes("private"), false);
      return true;
    });
    assert.equal(f.count(), 2);
  } finally { f.rpc.close(); }
});

test("mutating requests and non-auth errors are never replayed", async () => {
  const f = fixture(async method => {
    if (method === "turn/start") throw Error("401 Unauthorized");
    if (method === "account/rateLimits/read") throw Error("network offline");
    return {};
  });
  try {
    await assert.rejects(f.rpc.call("turn/start"), /401/);
    await assert.rejects(f.rpc.call("account/rateLimits/read"), /network offline/);
    assert.equal(f.count(), 1);
    assert.equal(f.calls.filter(c => c.method === "turn/start").length, 1);
  } finally { f.rpc.close(); }
});

test("failed initialization discards the half-initialized process and permits a later reconnect", async () => {
  const f = fixture(async (method, generation) => {
    if (method === "initialize" && generation === 1) throw Error("initialization failed");
    return {};
  });
  try {
    await assert.rejects(f.rpc.call("hooks/list"), /initialization failed/);
    assert.equal(f.rpc.child, null);
    await f.rpc.call("hooks/list");
    assert.equal(f.count(), 2);
  } finally { f.rpc.close(); }
});

test("Codex account changes invalidate both successful cached quotas and cached authentication errors", async () => {
  let now = 1000000, revision = 1, reads = 0, failed = false;
  const rpc = { generation: 1, async connect() { this.generation = revision; } };
  const adapter = new CodexHookDesktop({ rpc, async quotas() {
    reads++;
    if (failed) throw Error("Codex sign-in is unavailable (HTTP 401).");
    return { accountId: "account-" + revision, checkedAt: now,
      five: { remaining: revision === 1 ? 2 : 90, resetsAt: 3000 }, weekly: { remaining: 90, resetsAt: 10000 } };
  }, close() {} }, { now: () => now, command: "guard", notifier: {} });
  assert.equal((await adapter.quotas()).accountId, "account-1");
  revision = 2;
  now += 1;
  assert.equal((await adapter.quotas()).accountId, "account-2");
  assert.equal(reads, 2);
  revision = 3; failed = true;
  await assert.rejects(adapter.quotas(), /401/);
  await assert.rejects(adapter.quotas(), /401/);
  assert.equal(reads, 3);
  revision = 4; failed = false;
  assert.equal((await adapter.quotas()).accountId, "account-4");
});
