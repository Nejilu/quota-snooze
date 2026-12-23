// End-to-end check against the installed Antigravity app and the running Quota
// Snooze service. It temporarily raises the Antigravity threshold to 100% so the
// next model call is held, starts one tiny conversation, checks that it stays
// held without a reply, then restores the threshold and checks that the same turn
// finishes. Costs one tiny model request. Refuses to run while another
// Antigravity conversation is running, because the 100% threshold would hold it.
import { setTimeout as delay } from "node:timers/promises";
import { AntigravityApi } from "../src/antigravity.mjs";

const origin = "http://127.0.0.1:" + (process.env.QUOTA_PORT ?? 47831);
const service = "product.v1.ConversationService";
const model = process.argv[2] ?? "gemini-4-neon-low";
const api = new AntigravityApi();
const state = async () => (await fetch(origin + "/api/state?provider=antigravity")).json();
async function post(route, token, body = {}) {
  const response = await fetch(origin + route + "?provider=antigravity", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Quota-Token": token }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}
async function until(check, label, seconds = 90) {
  for (let i = 0; i < seconds * 2; i++) { const value = await check(); if (value) return value; await delay(500); }
  throw Error("Timeout: " + label);
}
const runState = async id => (await api.call(service, "GetConversation", { conversationId: id })).state?.runState;

const before = await state();
if (before.version < "0.3.0") throw Error("The running Quota Snooze service is older than 0.3.0. Reopen it first.");
if (before.taskError) throw Error(before.taskError);
const { conversations = [] } = await api.call(service, "ListConversations", { pageSize: 50 });
if (conversations.some(c => c.state?.runState === "RUN_STATE_RUNNING"))
  throw Error("Another Antigravity conversation is running. Run this check when Antigravity is idle.");
let id = null;
try {
  await post("/api/config", before.token, { ...before.config, fiveReserve: 100 });
  if (!before.enabled) await post("/api/start", before.token);
  const created = await api.call(service, "CreateConversation", { title: "Quota Snooze native check", model,
    tags: ["quota-snooze-test"], prompt: [{ text: "Reply with exactly OK. Do not use any tools." }] });
  id = created.conversation.id;
  console.log("Conversation " + id + " started on " + model + ".");
  await until(async () => (await state()).paused.some(r => r.id === "agy-" + id && r.phase === "paused"), "hold confirmed");
  console.log("PASS: Quota Snooze confirmed the hold (PreInvocation acknowledged).");
  await delay(10000);
  const held = await runState(id);
  if (held !== "RUN_STATE_RUNNING") throw Error("Expected the turn to stay running while held, got " + held);
  console.log("PASS: after 10 s the turn is still waiting, with no model reply.");
  await post("/api/config", before.token, before.config);
  await until(async () => !(await state()).paused.some(r => r.id === "agy-" + id), "release acknowledged");
  console.log("PASS: lowering the threshold released the hold.");
  await until(async () => (await runState(id)) === "RUN_STATE_IDLE", "turn finished");
  console.log("PASS: the same turn finished after release.");
} catch (error) {
  console.error("FAIL: " + error.message);
  process.exitCode = 1;
} finally {
  const now = await state();
  await post("/api/config", now.token, before.config).catch(() => {});
  if (!before.enabled) await post("/api/stop", now.token).catch(() => {});
  if (id) await api.call(service, "UpdateConversation", { conversationId: id, annotations: { archived: true } }).catch(() => {});
  console.log("Settings restored" + (id ? "; test conversation archived." : "."));
}
