import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { claudeDir } from "./claude-auth.mjs";

// Discovery is not evidence of a running turn. In particular, a VM process or
// an unarchived session file must never increase the managed running count.
export async function coworkSessions(dir = claudeDir()) {
  const config = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"));
  if (!config.lastKnownAccountUuid) return [];
  const root = path.join(dir, "local-agent-mode-sessions", config.lastKnownAccountUuid);
  const result = [];
  for (const org of await readdir(root, { withFileTypes: true }).catch(e => {
    if (e.code === "ENOENT") return [];
    throw e;
  })) {
    if (!org.isDirectory()) continue;
    for (const name of await readdir(path.join(root, org.name))) {
      if (!/^local_[\w-]+\.json$/.test(name)) continue;
      try {
        const s = JSON.parse(await readFile(path.join(root, org.name, name), "utf8"));
        if (!s.isArchived && !s.isChatSession && s.sessionType !== "chat" &&
            typeof s.vmProcessName === "string" && s.vmProcessName &&
            /^[A-Za-z]:[\\/]/.test(s.cwd ?? "") &&
            /^[\w-]{1,100}$/.test(s.sessionId ?? "") && /^[\w-]{1,100}$/.test(s.cliSessionId ?? "")) {
          result.push({ id: s.sessionId, cliSessionId: s.cliSessionId,
            title: s.title || "Untitled conversation", accountId: config.lastKnownAccountUuid + ":" + org.name,
            hostLoop: s.hostLoopMode === true,
            lastActivityAt: Number.isFinite(s.lastActivityAt) ? s.lastActivityAt : null });
        }
      } catch (e) { if (e.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e; }
    }
  }
  return result;
}
