import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { coworkSessions } from "../src/cowork.mjs";
import { ClaudeDesktop } from "../src/claude.mjs";
import { observeBoundary, probeRequest } from "../src/cowork-probe.mjs";
import { buildCoworkProbe } from "../scripts/cowork-plugin.mjs";

const session = { sessionId: "local_cowork", cliSessionId: "cowork-cli", vmProcessName: "vm-test",
  cwd: "C:\\Work", hostLoopMode: true, title: "Cowork test", lastActivityAt: 1234 };
const event = { sessionId: session.cliSessionId, event: "PreToolUse", nonce: "nonce", pid: 1234 };

test("Cowork discovery filters account, archived, chat and unknown hosts without inferring activity", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cowork-catalogue-"));
  try {
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ lastKnownAccountUuid: "current" }));
    const write = async (account, name, changes) => {
      const folder = path.join(dir, "local-agent-mode-sessions", account, "org");
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, name + ".json"), JSON.stringify({ ...session, ...changes }));
    };
    await write("current", "local_ok", {});
    await write("current", "local_archived", { isArchived: true });
    await write("current", "local_chat", { sessionType: "chat" });
    await write("current", "local_remote", { cwd: "/remote" });
    await write("current", "local_unknown", { vmProcessName: null });
    await write("other", "local_other", {});
    const sessions = await coworkSessions(dir);
    assert.equal(sessions.length, 1);
    assert.deepEqual(Object.keys(sessions[0]).sort(), ["accountId", "cliSessionId", "hostLoop", "id", "lastActivityAt", "title"]);
    assert.equal(sessions[0].accountId, "current:org");
    assert.equal(sessions[0].active, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Cowork discovery and hook observations never activate unverified control", async () => {
  const desktop = new ClaudeDesktop({ sessions: async () => [],
    cowork: async () => [{ id: session.sessionId, cliSessionId: session.cliSessionId, title: session.title,
      hostLoop: true, lastActivityAt: 1234 }], quota: async () => {}, now: () => 5000 });
  const store = { state: { enabled: true, paused: [] } };
  desktop.bind(store);
  assert.deepEqual(await desktop.threads(), []);
  assert.deepEqual(await desktop.observe(event), { action: "continue" });
  assert.deepEqual(await desktop.observeCowork(event), { action: "continue" });
  assert.deepEqual(await desktop.threads(), []);
  assert.equal(desktop.coworkStatus().controlSupported, false);
  assert.equal(desktop.coworkStatus().sessions[0].hookSeenAt, 5000);
  assert.deepEqual(store.state.paused, []);
  await assert.rejects(desktop.inspect(session.sessionId), /no longer connected/);
});

test("Cowork probe sends only identifiers over authenticated loopback, never prompts or quota requests", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cowork-probe-"));
  try {
    const file = path.join(dir, "control.json");
    await writeFile(file, JSON.stringify({ origin: "http://127.0.0.1:47831", token: "secret" }));
    let calls = 0;
    await observeBoundary({ sessionId: "cowork-cli", event: "PreToolUse", prompt: "private", tool_input: "private" }, file,
      async (url, options) => {
        calls++;
        assert.equal(String(url), "http://127.0.0.1:47831/api/claude/cowork-probe");
        assert.equal(options.headers["X-Claude-Hook-Token"], "secret");
        assert.deepEqual(Object.keys(JSON.parse(options.body)).sort(), ["event", "nonce", "pid", "sessionId"]);
        return { ok: true };
      });
    assert.equal(calls, 1);
    await writeFile(file, JSON.stringify({ origin: "https://example.com", token: "secret" }));
    await assert.rejects(observeBoundary({ sessionId: "cowork-cli", event: "PreToolUse" }, file), /Invalid local/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("plugin probe speaks MCP and returns no additional conversation text", async () => {
  const request = (method, params) => ({ jsonrpc: "2.0", id: 1, method, params });
  assert.equal((await probeRequest(request("initialize"))).result.capabilities.tools.constructor, Object);
  assert.equal((await probeRequest(request("tools/list"))).result.tools[0].name, "observe_boundary");
  let observed;
  const call = request("tools/call", { name: "observe_boundary", arguments: { sessionId: "cowork-cli", event: "PreToolUse" } });
  const response = await probeRequest(call, "control", async input => { observed = input; });
  assert.equal(observed.sessionId, "cowork-cli");
  assert.equal(response.result.content[0].text, "{}");
  const failed = await probeRequest(call, "control", async () => { throw Error("private details"); });
  assert.equal(failed.result.isError, true);
  assert.equal(JSON.stringify(failed).includes("private details"), false);
  assert.equal(await probeRequest({ method: "notifications/initialized" }), null);
});

test("generated Cowork package uses supported plugin hooks and carries no credentials", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cowork-package-"));
  try {
    await buildCoworkProbe(dir);
    const manifest = JSON.parse(await readFile(path.join(dir, ".claude-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, "quota-snooze-cowork-probe");
    const hooks = JSON.parse(await readFile(path.join(dir, "hooks", "hooks.json"), "utf8"));
    assert.equal(hooks.hooks.PreToolUse[0].hooks[0].type, "mcp_tool");
    const input = hooks.hooks.PreToolUse[0].hooks[0].input;
    assert.deepEqual(Object.keys(input).sort(), ["event", "sessionId"]);
    const mcp = JSON.parse(await readFile(path.join(dir, ".mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.guard.command, process.execPath);
    assert.equal(mcp.mcpServers.guard.env, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
