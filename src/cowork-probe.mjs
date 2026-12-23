import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Experimental plugin transport test only. It never holds a tool, sends a
// continuation, queries cloud quotas or accesses Cowork's VM control service.
export async function observeBoundary(input, controlFile, fetcher = fetch) {
  if (!/^[\w-]{1,100}$/.test(input?.sessionId ?? "") ||
      !["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "StopFailure"].includes(input?.event))
    throw Error("Invalid boundary metadata.");
  const control = JSON.parse(await readFile(controlFile, "utf8"));
  const url = new URL(control.origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
    throw Error("Invalid local control address.");
  const response = await fetcher(new URL("/api/claude/cowork-probe", url), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json", "X-Claude-Hook-Token": control.token },
    body: JSON.stringify({ sessionId: input.sessionId, event: input.event, nonce: randomUUID(), pid: process.pid }),
  });
  if (!response.ok) throw Error("Quota Snooze probe unavailable.");
}

export async function probeRequest(message, controlFile, observer = observeBoundary) {
  if (!Object.hasOwn(message, "id")) return null;
  const reply = result => ({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize") return reply({ protocolVersion: "2024-11-05",
    capabilities: { tools: {} }, serverInfo: { name: "quota-snooze-cowork-probe", version: "0.1.0" } });
  if (message.method === "ping") return reply({});
  if (message.method === "tools/list") return reply({ tools: [{ name: "observe_boundary",
    description: "Record Cowork hook connectivity locally. Does not pause or resume work.",
    inputSchema: { type: "object", properties: { sessionId: { type: "string" }, event: { type: "string" } },
      required: ["sessionId", "event"], additionalProperties: false } }] });
  if (message.method === "tools/call" && message.params?.name === "observe_boundary") {
    try {
      await observer(message.params.arguments, controlFile);
      return reply({ content: [{ type: "text", text: "{}" }] });
    } catch {
      // No private paths, tokens or hook input in diagnostic output.
      return reply({ isError: true, content: [{ type: "text", text: "Local Cowork probe unavailable." }] });
    }
  }
  return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (Buffer.byteLength(line) > 8192) { process.exitCode = 1; break; }
    try {
      const result = await probeRequest(JSON.parse(line), process.argv[2]);
      if (result) process.stdout.write(JSON.stringify(result) + "\n");
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null,
      error: { code: -32700, message: "Invalid JSON-RPC request" } }) + "\n"); }
  }
}
