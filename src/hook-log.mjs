import { appendFile, stat, rename } from "node:fs/promises";
import path from "node:path";

// Bounded local diagnostics: identifiers and lifecycle only, never hook input,
// commands, prompts, tool arguments, credentials or conversation content.
export async function logHook(controlFile, event) {
  const file = path.join(path.dirname(controlFile), "hooks.jsonl");
  return writeDiagnostic(file, event);
}
export async function writeDiagnostic(file, event, maxBytes = 512 * 1024) {
  try {
    if ((await stat(file).catch(() => null))?.size > maxBytes)
      await rename(file, file + ".previous").catch(() => {});
    await appendFile(file, JSON.stringify({ at: Date.now(), ...event }) + "\n", { mode: 0o600 });
  } catch { /* Diagnostics must not change the hook's verdict. */ }
}
