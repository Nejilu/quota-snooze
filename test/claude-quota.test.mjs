import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClaudeQuotaReader, CLAUDE_QUOTA_INTERVAL as interval } from "../src/claude-quota.mjs";
import { retryAfterDate } from "../src/claude-auth.mjs";

const quota = now => ({ checkedAt: now, accountId: "account:org", allowed: true,
  five: { remaining: 70, resetsAt: now / 1000 + 18000 }, weekly: { remaining: 60, resetsAt: now / 1000 + 604800 } });
const limited = retryAt => Object.assign(Error("HTTP 429"), { status: 429, retryAt });

test("Retry-After accepts seconds and HTTP dates, rejects invalid or past values", () => {
  const now = Date.UTC(2026, 10, 17, 15);
  assert.equal(retryAfterDate("90", now), now + 90000);
  assert.equal(retryAfterDate(new Date(now + 60000).toUTCString(), now), now + 60000);
  for (const value of [null, "", "bad", "-3", new Date(now - 1).toUTCString()])
    assert.equal(retryAfterDate(value, now), null);
});

test("quota cache is single-flight, keeps observation time, and refreshes once per interval", async () => {
  let now = 1_000_000, calls = 0;
  const r = new ClaudeQuotaReader(async () => { calls++; return quota(now); }, { now: () => now });
  const reads = await Promise.all([r.read(), r.read(), r.read()]);
  assert.equal(calls, 1);
  now += interval - 1;
  assert.equal((await r.read()).checkedAt, reads[0].checkedAt);
  assert.equal(calls, 1);
  now++;
  assert.equal((await r.read()).checkedAt, now);
  assert.equal(calls, 2);
});

test("429 holds its error during backoff, grows delays, honors Retry-After and recovers", async () => {
  let now = 1_000_000, calls = 0, fail = false, serverRetry;
  const r = new ClaudeQuotaReader(async () => {
    calls++;
    if (fail) throw limited(serverRetry);
    return quota(now);
  }, { now: () => now });
  const good = await r.read();
  fail = true;
  now += interval;
  for (const minutes of [5, 10, 20, 30, 30]) {
    const attempt = now;
    await assert.rejects(r.read(), e => e.status === 429 && e.retryAt === attempt + minutes * 60000);
    const count = calls;
    now += minutes * 60000 - 1;
    await assert.rejects(r.read(), /429/);
    assert.equal(calls, count);
    assert.equal(r.view().checkedAt, good.checkedAt);
    now++;
  }
  serverRetry = now + 2 * 60 * 60 * 1000;
  await assert.rejects(r.read(), e => e.retryAt === serverRetry);
  fail = false;
  now = serverRetry;
  assert.equal((await r.read()).checkedAt, now);
  assert.equal(r.view().rateLimited, false);
  assert.equal(r.state.failures, 0);
});

test("restart and diagnostic instances share both cached readings and server cooldown", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-cache-"));
  try {
    const file = path.join(dir, "quota.json");
    let now = 1_000_000, calls = 0, fail = false;
    const make = () => new ClaudeQuotaReader(async () => {
      calls++; if (fail) throw limited(); return quota(now);
    }, { now: () => now, file });
    await make().read();
    assert.equal((await make().read()).checkedAt, now);
    assert.equal(calls, 1);
    now += interval;
    fail = true;
    await assert.rejects(make().read(), /429/);
    await assert.rejects(make().read(), /429/);
    assert.equal(calls, 2);
    now += interval;
    await assert.rejects(make().read(), e => e.retryAt === now + 2 * interval);
    assert.equal(calls, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("overlapping processes do not issue a second request, and orphaned empty leases expire", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-lease-"));
  let release;
  try {
    const file = path.join(dir, "quota.json");
    const now = Date.now();
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const a = new ClaudeQuotaReader(async () => {
      started(); return new Promise(resolve => { release = () => resolve(quota(now)); });
    }, { file });
    let extra = 0;
    const b = new ClaudeQuotaReader(async () => { extra++; return quota(now); }, { file });
    const pending = a.read();
    await ready;
    await assert.rejects(b.read(), /in progress/);
    assert.equal(extra, 0);
    release(); await pending;
    await b.read();
    assert.equal(extra, 0);
    await writeFile(file + ".lock", "");
    const old = new Date(now - 180000);
    await utimes(file + ".lock", old, old);
    await b.read(); // Recover stale empty lease using its modification time.
    await b.read();
    assert.equal(extra, 0);
  } finally { release?.(); await rm(dir, { recursive: true, force: true }); }
});

test("a changed account never receives the previous account's cached quota", async () => {
  let account = "account", now = 1_000_000, calls = 0;
  const r = new ClaudeQuotaReader(async () => { calls++; return quota(now); }, {
    now: () => now, identity: async () => account,
  });
  await r.read();
  account = "different";
  await assert.rejects(r.read(), /account changed/);
  assert.equal(calls, 1);
  assert.equal(r.view().checkedAt, null);
});
