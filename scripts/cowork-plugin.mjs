import { mkdir, writeFile, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function buildCoworkProbe(destination = path.join(root, "output", "quota-snooze-cowork-probe")) {
  const json = async (name, value) => {
    const file = path.join(destination, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value, null, 2) + "\n");
  };
  await json(".claude-plugin/plugin.json", { name: "quota-snooze-cowork-probe", version: "0.1.0",
    description: "Experimental local hook connectivity probe. Does not pause or resume Cowork tasks.",
    author: { name: "Quota Snooze" } });
  await json(".mcp.json", { mcpServers: { guard: { command: process.execPath,
    args: ["${CLAUDE_PLUGIN_ROOT}/scripts/cowork-probe.mjs", path.join(root, "data", "claude", "hook-control.json")] } } });
  await json("hooks/hooks.json", { hooks: Object.fromEntries([
    "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "StopFailure",
  ].map(event => [event, [{ hooks: [{ type: "mcp_tool", server: "plugin:quota-snooze-cowork-probe:guard",
    tool: "observe_boundary", input: { sessionId: "${session_id}", event: "${hook_event_name}" }, timeout: 10 }] }]])) });
  await mkdir(path.join(destination, "scripts"), { recursive: true });
  await copyFile(path.join(root, "src", "cowork-probe.mjs"), path.join(destination, "scripts", "cowork-probe.mjs"));
  await writeFile(path.join(destination, "README.md"), "# Quota Snooze Cowork probe\n\nExperimental, read-only connectivity test for a local Cowork plugin. It sends only a session identifier, event name, random nonce and process ID to Quota Snooze on Windows loopback. It never pauses work, resumes work, reads quotas or sends conversation messages. The generated package references this PC's Node installation and Quota Snooze control file; it contains no credentials. It must be imported through Claude's supported plugin interface. A CLI validation or CLI hook test does not certify Cowork runtime behavior.\n");
  return destination;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(await buildCoworkProbe());
