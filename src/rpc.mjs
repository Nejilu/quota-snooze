import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
const exec = promisify(execFile);
export async function findCodex() {
  if (process.env.QUOTA_CODEX_PATH) return process.env.QUOTA_CODEX_PATH;
  if (process.env.CODEX_CLI_PATH) return process.env.CODEX_CLI_PATH;
  if (process.platform === "win32") {
    try {
      // Package registration is readable even when directory listing of
      // WindowsApps is denied. Do not retain a path from a removed update.
      const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "Get-AppxPackage -Name OpenAI.Codex | Select-Object -ExpandProperty InstallLocation"],
      { windowsHide: true, timeout: 10000 });
      for (const location of stdout.trim().split(/\r?\n/)) {
        if (!path.isAbsolute(location)) continue;
        const binary = path.join(location, "app", "resources", "codex.exe");
        if ((await stat(binary).catch(() => null))?.isFile()) return binary;
      }
    } catch { /* Older non-MSIX installations use the cache below. */ }
  }
  // Recent Desktop releases bundle their engine in the MSIX package and no
  // longer update the legacy LocalAppData/bin cache.
  const packages = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "WindowsApps");
  const installed = (await readdir(packages).catch(() => []))
    .filter(name => /^OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|arm64)__/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const name of installed) {
    const binary = path.join(packages, name, "app", "resources", "codex.exe");
    if ((await stat(binary).catch(() => null))?.isFile()) return binary;
  }
  const root = path.join(
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
    "OpenAI",
    "Codex",
    "bin",
  );
  const candidates = [];
  for (const dir of await readdir(root).catch(() => [])) {
    const p = path.join(root, dir, "codex.exe");
    try {
      candidates.push({ p, time: (await stat(p)).mtimeMs });
    } catch {}
  }
  candidates.sort((a, b) => b.time - a.time);
  if (!candidates.length)
    throw Error(
      "Codex binary not found. Open Codex Desktop or set QUOTA_CODEX_PATH.",
    );
  return candidates[0].p;
}

export async function credentialRevision() {
  const file = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "auth.json");
  try {
    const s = await stat(file, { bigint: true });
    return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  } catch (error) {
    if (error.code === "ENOENT") return "signed-out";
    throw Error("Cannot check the local Codex sign-in state.");
  }
}
export const isCodexAuthError = error => /\b401\b|\btoken_revoked\b|invalidated oauth token|refresh_token_(?:reused|expired|invalidated)|not authenticated|not logged in/i.test(error?.message ?? "");
const retryableRead = method => /^(?:account\/(?:read|rateLimits\/read)|hooks\/list|thread\/(?:read|list|turns\/list|goal\/get))$/.test(method);

export class CodexRpc {
  pending = new Map();
  next = 1;
  child = null;
  connecting = null;
  constructor({ spawnProcess = spawn, findBinary = findCodex, revision = credentialRevision, now = Date.now } = {}) {
    this.spawnProcess = spawnProcess;
    this.findBinary = findBinary;
    this.readRevision = revision;
    this.revision = null;
    this.generation = 0;
    this.now = now;
    this.nextBinaryCheck = 0;
  }
  async connect() {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const current = await this.readRevision();
      if (this.child && this.revision === current && this.now() < this.nextBinaryCheck) return;
      const binary = await this.findBinary();
      this.nextBinaryCheck = this.now() + 60000;
      if (this.child && this.revision === current && this.binary === binary) return;
      if (this.child) this.close();
      this.revision = current;
      try { await this.open(binary); }
      catch (error) { this.close(); throw error; }
    })().finally(() => (this.connecting = null));
    return this.connecting;
  }
  async open(binary) {
    this.binary = binary;
    const env = { ...process.env };
    delete env.CODEX_THREAD_ID;
    delete env.CODEX_SESSION_ID;
    const c = this.spawnProcess(this.binary, ["app-server", "--listen", "stdio://"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    this.child = c;
    this.generation++;
    c.stderr.on("data", () => {});
    const fail = (e) => {
      if (this.child !== c) return;
      this.child = null;
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    };
    c.on("error", fail);
    c.on("exit", () => fail(Error("Codex quota reader disconnected.")));
    c.stdin.on("error", fail);
    createInterface({ input: c.stdout }).on("line", (line) => {
      try {
        if (this.child !== c) return;
        const m = JSON.parse(line);
        if (m.id != null) {
          const p = this.pending.get(m.id);
          if (p) {
            this.pending.delete(m.id);
            m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);
          } else if (m.method)
            c.stdin.write(
              JSON.stringify({
                id: m.id,
                error: { code: -32601, message: "Read-only quota client" },
              }) + "\n",
            );
        }
      } catch {}
    });
    await this.raw("initialize", {
      clientInfo: {
        name: "quota_snooze",
        title: "Quota Snooze",
        version: "0.4.1",
      },
      capabilities: { experimentalApi: true },
    });
    c.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
  }
  raw(method, params = {}) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error("Request timed out: " + method));
      }, 20000);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }
  async call(method, params = {}) {
    await this.connect();
    const owner = this.child;
    try { return await this.raw(method, params); }
    catch (error) {
      if (!isCodexAuthError(error) || !retryableRead(method)) throw error;
      // Reload the app-owned credentials once. Never refresh/write credentials,
      // retry model work, or keep using the old account's in-memory grant.
      if (this.child === owner) this.close();
      await this.connect();
      try { return await this.raw(method, params); }
      catch (retryError) {
        if (!isCodexAuthError(retryError)) throw retryError;
        const failure = Error("Codex sign-in is unavailable (HTTP 401). Sign in to the current account in Codex; Quota Snooze will reconnect automatically.");
        failure.code = "CODEX_SIGN_IN_REQUIRED";
        throw failure;
      }
    }
  }
  close() {
    const c = this.child;
    this.child = null;
    for (const p of this.pending.values()) p.reject(Error("Closing"));
    this.pending.clear();
    c?.stdin.end();
    c?.kill();
  }
}
