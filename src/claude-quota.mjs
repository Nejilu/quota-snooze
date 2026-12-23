import { readFile, writeFile, mkdir, rename, open, unlink, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const CLAUDE_QUOTA_INTERVAL = 5 * 60 * 1000;
const defaultFile = fileURLToPath(new URL("../data/claude/quota-cache.json", import.meta.url));

function validQuota(q) {
  return q && Number.isFinite(q.checkedAt) && typeof q.accountId === "string" &&
    [q.five, q.weekly].every(w => w && Number.isFinite(w.remaining) && w.remaining >= 0 && w.remaining <= 100 && Number.isFinite(w.resetsAt));
}

// Shared by the monitor and doctor. Network attempts, successful readings and
// backoff survive restarts; no credentials or full usage responses are saved.
export class ClaudeQuotaReader {
  constructor(read, { now = Date.now, file = null, identity = null, interval = CLAUDE_QUOTA_INTERVAL, schedule = null } = {}) {
    this.readNetwork = read;
    this.now = now;
    this.file = file;
    this.identity = identity;
    this.interval = interval;
    // Optional: delay before the next reading, re-evaluated while waiting so new
    // activity can bring it forward. It never shortens an error or 429 backoff.
    this.schedule = schedule;
    this.retries = 0;
    this.state = { version: 1, nextAttempt: 0, failures: 0, rateLimited: false, quota: null, error: null };
  }
  static defaultFile = defaultFile;
  setFile(file) { this.file = file; }
  async load() {
    if (!this.file) return;
    try {
      const s = JSON.parse(await readFile(this.file, "utf8"));
      if (s.version !== 1 || !Number.isFinite(s.nextAttempt) || !Number.isInteger(s.failures) ||
          s.failures < 0 || typeof s.rateLimited !== "boolean" ||
          (s.quota !== null && !validQuota(s.quota)) ||
          (s.error !== null && typeof s.error !== "string")) return;
      this.state = s;
    } catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
  }
  async save() {
    if (!this.file) return;
    const tmp = this.file + ".tmp";
    await writeFile(tmp, JSON.stringify(this.state) + "\n", { mode: 0o600 });
    for (let n = 0; ; n++) {
      try { await rename(tmp, this.file); return; }
      catch (error) {
        if (n >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        await delay(30 * (2 ** n));
      }
    }
  }
  read() {
    if (!this.flight) this.flight = this.cycle().finally(() => { this.flight = null; });
    return this.flight;
  }
  due() {
    const { nextAttempt, quota, error } = this.state;
    return this.schedule && quota && !error ? Math.min(nextAttempt, quota.checkedAt + this.schedule(quota)) : nextAttempt;
  }
  cached() {
    if (this.now() >= this.due()) return null;
    if (this.state.error) {
      const error = Error(this.state.error);
      error.retryAt = this.state.nextAttempt;
      if (this.state.rateLimited) error.status = 429;
      throw error;
    }
    return this.state.quota;
  }
  async checkIdentity() {
    if (!this.identity || !this.state.quota) return;
    const account = await this.identity();
    if (!this.state.quota.accountId.startsWith(account + ":")) {
      this.state.quota = null;
      // Keep the cooldown when switching accounts, but never reuse old readings.
      this.state.error = "Claude account changed. Waiting for the next quota check.";
    }
  }
  async cycle() {
    let lease;
    if (this.file) {
      await mkdir(path.dirname(this.file), { recursive: true });
      // One attempt at a time across the daemon and diagnostic processes.
      try {
        lease = await open(this.file + ".lock", "wx", 0o600);
        await lease.writeFile(String(this.now()));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        // A crashed owner must not leave a permanent lock. The network request
        // has a 15-second timeout; a two-minute lease is deliberately generous.
        const lockFile = this.file + ".lock";
        const stamp = Number(await readFile(lockFile, "utf8").catch(() => ""));
        const started = stamp > 0 ? stamp : (await stat(lockFile).catch(() => null))?.mtimeMs;
        if (Number.isFinite(started) && started > 0 && this.now() - started > 120000) {
          await unlink(this.file + ".lock").catch(() => {});
        }
        await this.load();
        await this.checkIdentity();
        const cached = this.cached();
        if (cached) return cached;
        throw Error("Another local quota check is in progress. Waiting for its result.");
      }
    }
    try {
      await this.load();
      await this.checkIdentity();
      const cached = this.cached();
      if (cached) return cached;
      try {
        const q = await this.readNetwork();
        this.state = { version: 1, quota: q, nextAttempt: this.now() + this.interval,
          failures: 0, rateLimited: false, error: null };
        this.retries = 0;
        await this.save();
        return q;
      } catch (error) {
        const rateLimited = error.status === 429;
        const failures = rateLimited ? Math.min(this.state.failures + 1, 30) : 0;
        const backoff = rateLimited ? Math.min(30 * 60 * 1000, this.interval * 2 ** Math.min(failures - 1, 10))
          // Retrying every minute exhausts the endpoint's allowance and turns a
          // passing failure into a 429, so only the first retry is quick.
          : this.retries++ ? 120000 : 60000;
        this.state = { ...this.state, failures, rateLimited, error: rateLimited
          ? "Claude temporarily limited quota checks (HTTP 429)." : error.message,
          nextAttempt: Math.max(this.now() + backoff, Number.isFinite(error.retryAt) ? error.retryAt : 0) };
        await this.save();
        const failure = Error(this.state.error);
        failure.status = error.status;
        failure.retryAt = this.state.nextAttempt;
        throw failure;
      }
    } finally {
      if (lease) { await lease.close(); await unlink(this.file + ".lock").catch(() => {}); }
    }
  }
  view() {
    return { rateLimited: this.state.rateLimited, nextAttempt: this.due(),
      checkedAt: this.state.quota?.checkedAt ?? null, interval: this.interval };
  }
}
