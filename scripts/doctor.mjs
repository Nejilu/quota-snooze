import { Desktop } from "../src/desktop.mjs";
import { ClaudeDesktop, claudeSessions } from "../src/claude.mjs";
import { CodexHookDesktop } from "../src/codex-hooks.mjs";
if (!process.argv.includes("--claude")) {
  const d = new Desktop();
  try {
    const q = await d.quotas();
    let adapter = d;
    try { await d.ipc.connect(); }
    catch (error) {
      if (error.cause?.code !== "ENOENT") throw error;
      adapter = new CodexHookDesktop(d);
    }
    console.log("Codex quota reader: connected");
    console.log("Binary: " + d.rpc.binary);
    console.log("5-hour quota: " + q.five.remaining + "% remaining");
    console.log("Weekly quota: " + q.weekly.remaining + "% remaining");
    if (adapter === d) {
      const threads = await d.threads();
      console.log("Loaded local conversations: " + threads.length);
      console.log("Active tasks: " + threads.filter((t) => t.active).length);
    } else {
      await adapter.threads();
      console.log("Codex hooks: approved");
      if (adapter.hookWarning) console.log(adapter.hookWarning);
      console.log("Runtime activity is tracked by the running Quota Snooze service.");
    }
  } catch (e) {
    console.error("Diagnostic: " + e.message);
    process.exitCode = 1;
  } finally {
    d.close();
  }
}
if (!process.argv.includes("--codex")) {
const claude = new ClaudeDesktop();
try {
  const q = await claude.quotas();
  console.log("Claude Code: quota connection available");
  console.log("5-hour quota: " + q.five.remaining + "% remaining");
  console.log("Weekly quota: " + q.weekly.remaining + "% remaining");
  console.log("Local Desktop conversations: " + (await claudeSessions()).length);
  console.log("Runtime pause/resume requires Quota Snooze hooks in new local Claude Code sessions.");
} catch (e) {
  console.error("Claude diagnostic: " + e.message);
  process.exitCode = 1;
} finally { claude.close(); }
}
