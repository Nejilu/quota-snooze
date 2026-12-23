import { AntigravityDesktop } from "../src/antigravity.mjs";

// An Antigravity adapter that never touches the real app or ~/.gemini.
export function offlineAntigravity() {
  return new AntigravityDesktop({
    api: { async call() { throw Error("Antigravity is not running."); } },
    readText: async () => { throw Object.assign(Error("missing"), { code: "ENOENT" }); },
    notifier: { open() {}, notify() {} },
  });
}
