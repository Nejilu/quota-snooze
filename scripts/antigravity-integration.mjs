import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityHookSettings, antigravityHooksFile } from "../src/antigravity.mjs";

// Adds (or removes) one named entry, "quota-snooze", to Antigravity's global
// hooks.json and keeps every other hook. The first change keeps a backup.
export async function installAntigravityHooks({ remove = false, file = antigravityHooksFile(), command } = {}) {
  const original = await readFile(file, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const settings = original === null ? {} : JSON.parse(original.trimStart());
  const next = antigravityHookSettings(settings, { remove, ...(command ? { command } : {}) });
  if (JSON.stringify(next) === JSON.stringify(settings)) return false;
  await mkdir(path.dirname(file), { recursive: true });
  if (original !== null) {
    await writeFile(file + ".quota-snooze-backup", original, { flag: "wx" }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const temp = file + ".quota-snooze-tmp";
  await writeFile(temp, JSON.stringify(next, null, 2) + "\n");
  await rename(temp, file);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const remove = process.argv.includes("--remove");
  await installAntigravityHooks({ remove });
  console.log(remove ? "Antigravity hooks removed." :
    "Quota Snooze hooks installed in " + antigravityHooksFile() + ". They apply to new model calls immediately.");
}
