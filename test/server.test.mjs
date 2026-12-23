import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { serve } from "../src/server.mjs";
import { offlineAntigravity } from "./helpers.mjs";
import { ClaudeDesktop } from "../src/claude.mjs";
test("restart preserves monitoring settings, paused ownership and the live hook control file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-restart-"));
  const desktop = { quotas: async () => { throw Error("offline"); }, threads: async () => [], close() {} };
  const app = await serve({ port: 0, antigravity: offlineAntigravity(), dataDir: dir, desktop,
    claude: new ClaudeDesktop({ sessions: async () => [], quota: async () => { throw Error("offline"); } }) });
  try {
    await app.engine.tick();
    await app.engine.configure({ fiveReserve: 5, weeklyReserve: 2 });
    await app.engine.enable(true);
    app.engine.store.state.paused.push({ id: "held", phase: "paused", turnId: "same-turn" });
    await app.engine.store.save();
    const state = await (await fetch(app.origin + "/api/state")).json();
    const restart = await fetch(app.origin + "/api/restart", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Quota-Token": state.token }, body: "{}" });
    assert.equal(restart.status, 200);
    await restart.json();
    await app.close();
    const saved = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8"));
    assert.equal(saved.enabled, true);
    assert.deepEqual(saved.config, { fiveReserve: 5, weeklyReserve: 2 });
    assert.equal(saved.paused[0].turnId, "same-turn");
    const control = JSON.parse(await readFile(path.join(dir, "claude", "hook-control.json"), "utf8"));
    assert.equal(control.stopped, undefined);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});
test("localhost API rejects cross-origin and unauthenticated mutations and serves the panel", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "quota-snooze-http-"));
  let desktopDisconnected = false;
  const desktop = {
    async quotas() {
      throw Error("Test disconnected");
    },
    async threads() {
      if (desktopDisconnected) throw Error("Desktop disconnected");
      return [];
    },
    close() {},
  };
  const claude = new ClaudeDesktop({ quota: async () => { throw Error("Test disconnected"); }, sessions: async () => [] });
  const app = await serve({ port: 0, antigravity: offlineAntigravity(), dataDir: dir, desktop, claude });
  try {
    const panel = await fetch(app.origin);
    assert.equal(panel.status, 200);
    assert.match(await panel.text(), /Quota Snooze/);
    assert.match(
      panel.headers.get("content-security-policy"),
      /frame-ancestors 'none'/,
    );
    const r = await fetch(app.origin + "/api/state");
    const s = await r.json();
    assert.equal(s.service, "quota-snooze");
    assert.equal(s.enabled, false);
    const post = (headers = {}, body = {}) =>
      fetch(app.origin + "/api/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    assert.equal((await post()).status, 403);
    assert.equal(
      (await post({ "X-Quota-Token": s.token, Origin: "https://example.com" }))
        .status,
      403,
    );
    assert.equal(
      (await post({ "X-Quota-Token": s.token, Origin: app.origin })).status,
      200,
    );
    const spoof = await new Promise((resolve) => {
      http.get(
        app.origin + "/api/state",
        { headers: { Host: "example.com" } },
        (r) => {
          r.resume();
          r.on("end", () => resolve(r.statusCode));
        },
      );
    });
    assert.equal(spoof, 403);
    const bad = await fetch(app.origin + "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Quota-Token": s.token },
      body: JSON.stringify({ fiveReserve: "bad", weeklyReserve: 10 }),
    });
    assert.equal(bad.status, 400);
    for (const route of ["/api/task/pause", "/api/task/resume"]) {
      const unauthorized = await fetch(app.origin + route, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "test" }),
      });
      assert.equal(unauthorized.status, 403);
      const invalid = await fetch(app.origin + route, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Quota-Token": s.token },
        body: JSON.stringify({ id: "../not-a-task" }),
      });
      assert.equal(invalid.status, 400);
    }
    desktopDisconnected = true;
    await app.engine.tick();
    const stop = await fetch(app.origin + "/api/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Quota-Token": s.token },
      body: "{}",
    });
    assert.equal(stop.status, 200);
    const state = await stop.json();
    assert.equal(state.taskError, "Desktop disconnected");
    assert.equal(state.quotaError, "Test disconnected");
    assert.equal((await post({ "X-Quota-Token": s.token })).status, 503);
    assert.equal(app.engine.view().enabled, false);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
