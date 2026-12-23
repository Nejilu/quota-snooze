// Native check that Codex really blocks a model request while Quota Snooze holds
// the PreModelRequest hook. Runs against an isolated test service (fake quota) and
// an isolated CLI test thread. Costs at most one tiny model request after release;
// with an exhausted quota that request is simply rejected by Codex.
// With --resume, the hold is released by a manual Resume below the threshold.
import { offlineAntigravity } from "../test/helpers.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { CodexRpc } from "../src/rpc.mjs";
import { CodexHookDesktop, codexHookPrefix } from "../src/codex-hooks.mjs";
import { ClaudeDesktop } from "../src/claude.mjs";
import { serve } from "../src/server.mjs";

const dir = path.resolve(".cache/codex-model-hold-" + Date.now());
await mkdir(dir, { recursive: true });
process.env.QUOTA_SNOOZE_CONTROL_FILE = path.join(dir, "data", "codex", "hook-control.json");
const native = new CodexRpc();
let app; const events = []; const seen = [];
const quota = { five: { remaining: 90, resetsAt: Date.now() / 1000 + 18000 },
  weekly: { remaining: 90, resetsAt: Date.now() / 1000 + 604800 }, accountId: "isolated-native-test", allowed: true };
const adapter = new CodexHookDesktop({ rpc: native, quotas: async () => ({ ...structuredClone(quota), checkedAt: Date.now() }),
  close() { native.close(); } }, { notifier: { open() {}, notify() {} } });
const original = adapter.observe.bind(adapter);
adapter.observe = async event => {
  seen.push({ event: event.event, turnId: event.turnId ?? null, held: event.held });
  if (event.event === "PreModelRequest" && quota.five.remaining === 90 && !event.held) {
    quota.five.remaining = 5; adapter.quotaReader.state.nextAttempt = 0;
  }
  return original(event);
};
async function until(check, label, seconds = 60) {
  for (let i = 0; i < seconds * 4; i++) { if (await check()) return; await delay(250); }
  throw Error("Timeout: " + label + " " + JSON.stringify({ seen: seen.slice(-6), error: app?.engine.error,
    paused: app?.engine.view().paused.map(p => ({ phase: p.phase, error: p.error })) }));
}
try {
  await native.connect();
  console.log("Installed binary: " + native.binary);
  createInterface({ input: native.child.stdout }).on("line", line => { try { events.push(JSON.parse(line)); } catch {} });
  const models = await native.call("model/list", {});
  const model = models.data.find(m => m.isDefault) ?? models.data[0];
  const result = await native.call("thread/start", { cwd: dir, model: model.id, approvalPolicy: "never", sandbox: "read-only" });
  const id = result.thread.id;
  adapter.sessions.set(id, { id: codexHookPrefix + id, cliSessionId: id, title: "Isolated PreModelRequest check" });
  app = await serve({ port: 0, antigravity: offlineAntigravity(), dataDir: path.join(dir, "data"), desktop: adapter,
    claude: new ClaudeDesktop({ sessions: async () => [], quota: async () => { throw Error("unused"); } }) });
  await app.engine.enable(true);
  await native.call("turn/start", { threadId: id, input: [{ type: "text", text: "Reply with exactly OK. Do not call tools." }], effort: "low" });
  await until(() => seen.some(e => e.event === "PreModelRequest"), "PreModelRequest hook fired");
  const first = seen.find(e => e.event === "PreModelRequest");
  console.log("PASS: PreModelRequest hook fired" + (first.turnId ? " with turn_id." : " WITHOUT turn_id (attributed to the prompt turn)."));
  await until(() => app.engine.view().paused.some(p => p.phase === "paused"), "PreModelRequest hold acknowledged");
  console.log("PASS: PreModelRequest hold acknowledged by the hook.");
  const before = events.length;
  await delay(5000);
  const during = events.slice(before).map(e => e.method).filter(m => /^(item\/|turn\/completed)/.test(m ?? ""));
  assert.deepEqual(during, [], "Codex produced model output while PreModelRequest was held: " + during.join(", "));
  console.log("PASS: no model output and no turn completion during a 5 s hold.");
  if (process.argv.includes("--resume")) {
    await app.engine.resumeThread(codexHookPrefix + id);
    console.log("Resume requested at " + quota.five.remaining + "% with a " + app.engine.view().config.fiveReserve + "% threshold.");
  } else {
    quota.five = { remaining: 95, resetsAt: quota.five.resetsAt + 18000 };
    adapter.quotaReader.state.nextAttempt = 0;
    await app.engine.tick();
  }
  await until(() => events.some(e => e.method === "turn/completed"), "turn completes after release", 120);
  const done = events.find(e => e.method === "turn/completed").params.turn;
  console.log("PASS: released; same turn finished with status " + done.status +
    (done.error ? " (" + (done.error.codexErrorInfo ?? done.error.message) + ")" : "") + ".");
} catch (error) {
  console.error(error.message); process.exitCode = 1;
} finally {
  if (app) {
    const control = process.env.QUOTA_SNOOZE_CONTROL_FILE;
    const saved = JSON.parse(await readFile(control, "utf8"));
    await writeFile(control, JSON.stringify({ ...saved, stopped: true }));
    await app.close();
  } else native.close();
}
