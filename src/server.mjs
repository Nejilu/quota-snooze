import http from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Store, validateConfig } from "./store.mjs";
import { Desktop } from "./desktop.mjs";
import { Engine } from "./engine.mjs";
import { ClaudeDesktop } from "./claude.mjs";
import { CodexHookDesktop, codexHookPrefix } from "./codex-hooks.mjs";
import { AntigravityDesktop } from "./antigravity.mjs";

export const version = "0.4.0";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function serve({
  port = Number(process.env.QUOTA_PORT ?? 47831),
  dataDir = path.join(root, "data"),
  desktop,
  claude = new ClaudeDesktop(),
  antigravity = new AntigravityDesktop(),
} = {}) {
  if (!desktop) {
    const native = new Desktop();
    try {
      await native.ipc.connect();
      desktop = native;
    } catch (error) {
      desktop = error.cause?.code === "ENOENT" ? new CodexHookDesktop(native) : native;
    }
  }
  const codexHooks = desktop instanceof CodexHookDesktop;
  const store = await new Store(dataDir).load();
  if (codexHooks) desktop.bind(store);
  const engine = new Engine(store, desktop);
  const claudeStore = await new Store(path.join(dataDir, "claude")).load();
  claude.bind(claudeStore);
  const claudeEngine = new Engine(claudeStore, claude);
  const antigravityStore = await new Store(path.join(dataDir, "antigravity")).load();
  antigravity.bind(antigravityStore);
  const antigravityEngine = new Engine(antigravityStore, antigravity);
  const engines = { codex: engine, claude: claudeEngine, antigravity: antigravityEngine };
  const stores = { codex: store, claude: claudeStore, antigravity: antigravityStore };
  const labels = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" };
  const token = randomBytes(32).toString("hex");
  const hooks = { claude: { desktop: claude, engine: claudeEngine },
    antigravity: { desktop: antigravity, engine: antigravityEngine } };
  if (codexHooks) hooks.codex = { desktop, engine };
  for (const [provider, hook] of Object.entries(hooks)) {
    hook.file = path.join(dataDir, provider, "hook-control.json");
    try { hook.token = JSON.parse(await readFile(hook.file, "utf8")).token; } catch {}
    if (!/^[a-f0-9]{64}$/.test(hook.token ?? "")) hook.token = randomBytes(32).toString("hex");
  }
  const writeHookState = async (hook, stopped) => {
    await mkdir(path.dirname(hook.file), { recursive: true });
    await writeFile(hook.file, JSON.stringify({ origin, token: hook.token, ...(stopped ? { stopped } : {}) }) + "\n", { mode: 0o600 });
  };
  const authorized = (provided, secret) => {
    const a = Buffer.from(provided ?? ""), b = Buffer.from(secret);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const view = (provider) => ({ ...engines[provider].view(), provider,
    controlMode: provider !== "codex" || codexHooks ? "hooks" : "native",
    providerLabel: { claude: "Claude Code", antigravity: "Antigravity" }[provider] ?? "OpenAI local",
    quotaWindows: engines[provider].desktop.quotaWindows ?? ["five", "weekly"],
    integration: provider === "claude"
      ? "Local Code sessions with Quota Snooze hooks. Cowork is not monitored."
      : provider === "antigravity"
        ? "Local Antigravity conversations pause at the next model call and continue in the same turn."
        : codexHooks
          ? "Local Codex Desktop conversations pause at the next hook and continue in the same turn."
          : "Codex and compatible local Work tasks. Hosted conversations are excluded.",
  });
  let origin,
    timer,
    closing = false,
    restarting = false,
    closePromise;
  const stopPolling = () => {
    closing = true;
    clearTimeout(timer);
  };
  const assets = new Map([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
    ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ]);
  const server = http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const json = (status, value) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.host !== new URL(origin).host)
        return json(403, { error: "Host not allowed." });
      if (req.headers.origin && req.headers.origin !== origin)
        return json(403, { error: "Origin not allowed." });
      const url = new URL(req.url, origin);
      // Hook credentials are separate from the browser token. No browser origin
      // is accepted here and only reduced event metadata reaches this route.
      if (req.method === "POST" && ["/api/codex/hook", "/api/claude/hook", "/api/antigravity/hook", "/api/claude/cowork-probe"].includes(url.pathname)) {
        const provider = url.pathname.split("/")[2];
        const hook = hooks[provider];
        if (!hook) return json(404, { error: "Hook integration inactive." });
        if (req.headers.origin || !authorized(req.headers["x-claude-hook-token"], hook.token))
          return json(403, { error: "Invalid hook token." });
        let body = "";
        for await (const c of req) {
          body += c;
          if (body.length > 2048) return json(413, { error: "Event too large." });
        }
        const event = JSON.parse(body);
        if (closing) return json(200, { action: restarting ? "wait" : "continue" });
        if (url.pathname.endsWith("/cowork-probe")) return json(200, await claude.observeCowork(event));
        if (provider !== "claude" && event.released === true) {
          hook.desktop.acknowledge(event);
          void hook.engine.tick().catch(e => { hook.engine.error = e.message; });
          return json(200, { action: "continue" });
        }
        const result = await hook.desktop.observe(event);
        if (closing) return json(200, { action: restarting ? "wait" : "continue" });
        if (result.action === "check") {
          const check = (async () => {
            await hook.engine.tick();
            // A poll already in flight may predate this event.
            if (!closing) await hook.engine.tick();
            hook.desktop.completeCheck(event.sessionId, event.nonce);
          })().catch(e => { hook.engine.error = e.message; });
          // A quota fetch can take seconds. Acknowledge a hold before the hook's
          // network deadline, then finish the check in the background.
          await Promise.race([check, delay(500)]);
          return json(200, closing ? { action: restarting ? "wait" : "continue" } : hook.desktop.verdict(event.sessionId, event.nonce));
        }
        return json(200, result);
      }
      const provider = url.searchParams.get("provider") ?? "codex";
      if (!Object.hasOwn(engines, provider)) return json(400, { error: "Unknown provider." });
      const selectedEngine = engines[provider], selectedStore = stores[provider];
      if (req.method === "GET" && assets.has(url.pathname)) {
        const [name, type] = assets.get(url.pathname);
        res.writeHead(200, { "Content-Type": type });
        res.end(await readFile(path.join(root, "public", name)));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state")
        return json(200, {
          service: "quota-snooze",
          version,
          ...view(provider),
          token,
        });
      if (
        req.method !== "POST" ||
        ![
          "/api/config",
          "/api/start",
          "/api/stop",
          "/api/forget",
          "/api/shutdown",
          "/api/restart",
          "/api/task/pause",
          "/api/task/resume",
          "/api/task/auto-resume",
        ].includes(url.pathname)
      )
        return json(404, { error: "Unknown route." });
      if (!authorized(req.headers["x-quota-token"], token))
        return json(403, { error: "Invalid session token. Reload the panel." });
      if (!req.headers["content-type"]?.startsWith("application/json"))
        return json(415, { error: "JSON is required." });
      let body = "";
      for await (const c of req) {
        body += c;
        if (body.length > 4096)
          return json(413, { error: "Request body is too large." });
      }
      const input = JSON.parse(body || "{}");
      if (closing) return json(503, { error: "Quota Snooze is shutting down." });
      if (["/api/task/pause", "/api/task/resume", "/api/task/auto-resume"].includes(url.pathname)) {
        if (typeof input.id !== "string" || !/^(?:codex-hook:)?[\w-]{1,100}$/.test(input.id))
          return json(400, { error: "Invalid task ID." });
        if (url.pathname.endsWith("/pause")) await selectedEngine.pauseThread(input.id);
        else if (url.pathname.endsWith("/auto-resume")) {
          if (typeof input.enabled !== "boolean") return json(400, { error: "Expected a boolean auto-resume setting." });
          await selectedEngine.setAutoResume(input.id, input.enabled);
        } else await selectedEngine.resumeThread(input.id);
      }
      if (url.pathname === "/api/config")
        await selectedEngine.configure(validateConfig(input));
      if (url.pathname === "/api/start") {
        if (selectedEngine.taskError) return json(503, { error: selectedEngine.taskError });
        await selectedEngine.enable(true);
        void selectedEngine.tick().catch((e) => {
          selectedEngine.error = e.message;
        });
      }
      if (url.pathname === "/api/stop") await selectedEngine.enable(false);
      if (url.pathname === "/api/forget") {
        if (selectedEngine.running) await selectedEngine.running;
        const r = selectedStore.state.paused.find((r) => r.id === input.id);
        if (!r) return json(404, { error: "Task not found." });
        if (selectedEngine.desktop.rebaseAccountPauses) await selectedEngine.setAutoResume(input.id, false);
        else if (provider !== "codex") {
          r.phase = "review";
          r.error = "Automatic resumption disabled. Cancel the waiting action in " + labels[provider] + " to take over.";
        } else selectedEngine.finish(r, "Tracking removed manually: " + r.title);
        await selectedStore.save();
      }
      if (url.pathname === "/api/shutdown") {
        stopPolling();
        try {
          await Promise.all(Object.values(engines).map(e => e.enable(false)));
          const hadClaudeHolds = claudeStore.state.paused.length > 0;
          claudeStore.state.paused = [];
          await claudeStore.save();
          antigravityStore.state.paused = [];
          await antigravityStore.save();
          if (codexHooks) {
            store.state.paused = store.state.paused.filter(record => !record.id.startsWith(codexHookPrefix));
            await store.save();
          }
          await Promise.all(Object.values(hooks).map(hook => writeHookState(hook, true)));
          // Older, already running hooks need one last successful poll to release.
          if (hadClaudeHolds) await delay(2500);
        } catch (error) {
          closing = false;
          timer = setTimeout(poll, 15000);
          throw error;
        }
        res.once("finish", () => {
          void close().catch(error => console.error(error.message));
        });
        return json(200, { ok: true });
      }
      if (url.pathname === "/api/restart") {
        restarting = true;
        stopPolling();
        res.once("finish", () => { void close().catch(error => console.error(error.message)); });
        return json(200, { ok: true });
      }
      json(200, view(provider));
    } catch (e) {
      json(400, { error: e.message });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  origin = "http://127.0.0.1:" + server.address().port;
  await Promise.all(Object.values(hooks).map(hook => writeHookState(hook, false)));
  const poll = async () => {
    try {
      await Promise.all(Object.values(engines).map(async e => {
        try { await e.tick(); } catch (error) { e.error = error.message; }
      }));
    } finally {
      if (!closing) timer = setTimeout(poll, 15000);
    }
  };
  void poll();
  function close() {
    if (closePromise) return closePromise;
    stopPolling();
    closePromise = (async () => {
      try {
        await Promise.all(Object.values(engines).map(async e => {
          if (e.running) await e.running;
          await e.store.save();
        }));
      } finally {
        desktop.close();
        claude.close();
        antigravity.close();
        await new Promise(resolve => server.close(resolve));
      }
    })();
    return closePromise;
  }
  return { server, engine, claudeEngine, antigravityEngine, origin, close };
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const app = await serve();
    console.log("Quota Snooze : " + app.origin);
    for (const signal of ["SIGINT", "SIGTERM"])
      process.on(signal, () => {
        void app.close().then(() => process.exit(0));
      });
  } catch (e) {
    console.error(
      e.code === "EADDRINUSE"
        ? "Quota Snooze is already running on the configured port."
        : e.message,
    );
    process.exitCode = 1;
  }
}
