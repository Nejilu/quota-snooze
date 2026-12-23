import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { logHook } from "./hook-log.mjs";

// Kept here (not imported from antigravity.mjs) so the hook process stays small.
export const quotaStopPattern = /quota|exhaust|rate.?limit|\b429\b|usage limit|capacity/i;

// Claude supplies a full event on stdin. Forward identifiers only: never prompt
// text, transcripts, tool arguments, OAuth tokens, or the surrounding environment.
export async function runHook(input, controlFile, { desktop = !!process.env.CLAUDE_CODE_DESKTOP_APP_VERSION,
  pid = process.ppid, fetcher = fetch, sleep = delay, provider = "claude" } = {}) {
  if (provider === "claude" && (!desktop || process.env.CLAUDE_CODE_REMOTE === "true")) return;
  const nonce = randomUUID();
  const receipts = provider !== "claude";
  let metadata;
  if (provider === "antigravity") {
    // Antigravity payloads are camelCase. Only the model ID and whether a Stop
    // was caused by a quota error leave this process, never the error text.
    const model = typeof input.modelName === "string" && /^[\w.:-]{1,100}$/.test(input.modelName) ? input.modelName : undefined;
    metadata = { sessionId: input.conversationId, event: input.hookEventName, nonce, pid, model,
      ...(input.hookEventName === "Stop" ? { quotaError: input.terminationReason === "ERROR" &&
        quotaStopPattern.test(String(input.error ?? "")) } : {}) };
  } else {
    metadata = { sessionId: input.session_id, event: input.hook_event_name, nonce, pid,
      ...(provider === "codex" ? { turnId: input.turn_id } : {}) };
  }
  const audit = (stage, extra = {}) => logHook(controlFile, {
    stage, sessionId: metadata.sessionId, turnId: input.turn_id ?? null,
    event: metadata.event, nonce, pid, toolName: input.tool_name ?? null, ...extra,
  });
  await audit("started");
  let held = false;
  for (;;) {
    try {
      const control = JSON.parse(await readFile(controlFile, "utf8"));
      if (control.stopped === true) { await audit("released", { reason: "shutdown" }); return; }
      const url = new URL(control.origin);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
        throw Error("Invalid local control address");
      const response = await fetcher(new URL("/api/" + provider + "/hook", url), {
        method: "POST", headers: { "Content-Type": "application/json", "X-Claude-Hook-Token": control.token },
        body: JSON.stringify({ ...metadata, ...(receipts ? { held } : {}) }),
        signal: AbortSignal.timeout(10000), redirect: "error",
      });
      if (!response.ok) throw Error("Hook unavailable");
      const result = await response.json();
      if (result.action === "continue") {
        if (receipts) {
          // A lost HTTP response must not be reported as a successful resume.
          // Receipts are idempotent and contain no conversation content.
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const ack = await fetcher(new URL("/api/" + provider + "/hook", url), {
                method: "POST", headers: { "Content-Type": "application/json", "X-Claude-Hook-Token": control.token },
                body: JSON.stringify({ ...metadata, released: true }), signal: AbortSignal.timeout(3000), redirect: "error",
              });
              if (!ack.ok) throw Error("Receipt unavailable");
              break;
            } catch { if (attempt < 2) await sleep(250); }
          }
        }
        await audit("released", { held }); return;
      }
      if (result.action !== "wait") throw Error("Invalid hook response");
      if (!held) await audit("held");
      held = true;
    } catch {
      // Preserve an acknowledged pause through connection failures. An explicit
      // shutdown is recorded in the control file and releases the hook.
      if (!held) return;
    }
    await sleep(2000);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const provider = ["codex", "antigravity"].includes(process.argv[3]) ? process.argv[3] : "claude";
  try {
    let text = "";
    for await (const c of process.stdin) { text += c; if (text.length > 8 * 1024 * 1024) break; }
    const input = JSON.parse(text);
    await runHook(input, process.env.QUOTA_SNOOZE_CONTROL_FILE ?? process.argv[2], { provider });
    if (provider === "codex" && input.hook_event_name === "Stop") process.stdout.write("{}\n");
  } catch { /* A hook adds no text to the conversation, including on failure. */ }
  // Antigravity expects a JSON object; an empty one keeps its default behaviour.
  if (provider === "antigravity") process.stdout.write("{}\n");
}
