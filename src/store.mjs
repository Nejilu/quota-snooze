import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeDiagnostic } from "./hook-log.mjs";

export const defaults = { fiveReserve: 10, weeklyReserve: 10 };
export function validateConfig(c) {
  if (!c || Object.keys(c).some((k) => !Object.hasOwn(defaults, k)))
    throw Error("Unknown settings.");
  const result = {};
  for (const key of Object.keys(defaults)) {
    const n = c[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 100)
      throw Error("Thresholds must be between 0 and 100%.");
    result[key] = n;
  }
  return result;
}
export class Store {
  constructor(dir) {
    this.file = path.join(dir, "state.json");
    this.state = {
      version: 1,
      config: { ...defaults },
      enabled: false,
      paused: [],
      events: [],
    };
    this.queue = Promise.resolve();
  }
  async load() {
    await mkdir(path.dirname(this.file), { recursive: true });
    try {
      const s = JSON.parse(await readFile(this.file, "utf8"));
      if (
        s.version !== 1 ||
        !Array.isArray(s.paused) ||
        !Array.isArray(s.events) ||
        typeof s.enabled !== "boolean"
      )
        throw Error("format");
      validateConfig(s.config);
      this.state = s;
    } catch (e) {
      if (e.code !== "ENOENT")
        throw Error(
          "data/state.json is invalid. Restore it before starting monitoring.",
        );
    }
    return this;
  }
  save() {
    const text = JSON.stringify(this.state, null, 2) + "\n";
    const run = async () => {
      await writeFile(this.file + ".tmp", text, { mode: 0o600 });
      for (let i = 0; ; i++) {
        try {
          await rename(this.file + ".tmp", this.file);
          break;
        } catch (e) {
          if (i >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
          await delay(40 * 2 ** i);
        }
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
  log(message, level = "info") {
    this.state.events.unshift({ at: Date.now(), message, level });
    this.state.events = this.state.events.slice(0, 80);
  }
  audit(event) {
    return writeDiagnostic(path.join(path.dirname(this.file), "monitor.jsonl"), event, 2 * 1024 * 1024);
  }
}
