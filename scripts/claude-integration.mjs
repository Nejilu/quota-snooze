import { readFile, mkdir, copyFile, writeFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { claudeEvents } from "../src/claude.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export function hookSettings(settings, { remove = false, executable = process.execPath, rootDir = root } = {}) {
  const hookFile = path.join(rootDir, "src", "claude-hook.mjs");
  const controlFile = path.join(rootDir, "data", "claude", "hook-control.json");
  const result = structuredClone(settings);
  result.hooks ??= {};
  for (const event of claudeEvents) {
    const groups = (result.hooks[event] ?? []).map(group => ({ ...group,
      hooks: group.hooks.filter(h => !h.args?.includes(hookFile)),
    })).filter(group => group.hooks.length);
    if (!remove) groups.push({ hooks: [{ type: "command", command: executable,
      args: [hookFile, controlFile], timeout: 8 * 24 * 60 * 60,
      ...(event === "PreToolUse" ? { onFailure: "block" } : {}),
      statusMessage: "Quota Snooze", }] });
    if (groups.length) result.hooks[event] = groups;
    else delete result.hooks[event];
  }
  if (!Object.keys(result.hooks).length) delete result.hooks;
  return result;
}

export async function installClaudeIntegration({ remove = false, file = path.join(os.homedir(), ".claude", "settings.json") } = {}) {
  let settings = {};
  try { settings = JSON.parse(await readFile(file, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const next = hookSettings(settings, { remove });
  if (JSON.stringify(settings) === JSON.stringify(next)) return;
  await mkdir(path.dirname(file), { recursive: true });
  // Keep the original settings next to the file. Never replace an existing backup.
  await copyFile(file, file + ".quota-snooze-backup", 1).catch(e => {
    if (!["ENOENT", "EEXIST"].includes(e.code)) throw e;
  });
  await writeFile(file + ".quota-snooze-tmp", JSON.stringify(next, null, 2) + "\n");
  await rename(file + ".quota-snooze-tmp", file);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await installClaudeIntegration({ remove: process.argv.includes("--remove") });
  console.log(process.argv.includes("--remove") ? "Claude hooks removed." : "Claude hooks installed. Start a new local Claude Code session to activate them.");
}
