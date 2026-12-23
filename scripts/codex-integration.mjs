import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codexEvents, codexHookCommand } from "../src/codex-hooks.mjs";

export function codexHookSettings(settings, { remove = false, command = codexHookCommand() } = {}) {
  const next = structuredClone(settings);
  next.hooks ??= {};
  for (const event of codexEvents) {
    const groups = (next.hooks[event] ?? []).map(group => ({
      ...group,
      hooks: group.hooks.filter(hook => hook.command !== command),
    })).filter(group => group.hooks.length);
    if (!remove) groups.push({ hooks: [{
      type: "command", command,
      timeout: event === "Interrupt" || event === "SessionEnd" ? 3 : 8 * 24 * 60 * 60,
      statusMessage: "Quota Snooze is checking Codex quota",
    }] });
    if (groups.length) next.hooks[event] = groups;
    else delete next.hooks[event];
  }
  if (!Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

export async function installCodexHooks({ remove = false, file = path.join(
  process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "hooks.json",
) } = {}) {
  let settings = {};
  const original = await readFile(file, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (original !== null) settings = JSON.parse(original.replace(/^\uFEFF/, ""));
  const next = codexHookSettings(settings, { remove });
  if (JSON.stringify(next) === JSON.stringify(settings)) return;
  await mkdir(path.dirname(file), { recursive: true });
  if (original !== null) {
    await writeFile(file + ".quota-snooze-backup", original, { flag: "wx" }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const temp = file + ".quota-snooze-tmp";
  await writeFile(temp, JSON.stringify(next, null, 2) + "\n");
  await rename(temp, file);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const remove = process.argv.includes("--remove");
  await installCodexHooks({ remove });
  console.log(remove ? "Codex hooks removed." : "Quota Snooze hooks installed. Review them in Codex Settings > Hooks.");
}
