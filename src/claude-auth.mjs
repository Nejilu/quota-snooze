import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createDecipheriv } from "node:crypto";
import path from "node:path";

const exec = promisify(execFile);
export const claudeDir = () => path.join(process.env.APPDATA, "Claude");

const signIn = "Sign in to Claude Desktop first.";
export async function claudeConfig(dir = claudeDir()) {
  let config;
  try { config = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")); }
  catch (error) { throw error.code === "ENOENT" ? Error(signIn) : error; }
  if (!config.lastKnownAccountUuid) throw Error(signIn);
  return config;
}

// Read the existing Windows user's Desktop credential. Never refresh, rewrite,
// return it over HTTP, or include it in errors/logs.
export async function desktopCredential(dir = claudeDir()) {
  const config = await claudeConfig(dir);
  const script = `Add-Type -AssemblyName System.Security
$s=Get-Content -Raw -LiteralPath $env:QUOTA_CLAUDE_LOCAL_STATE | ConvertFrom-Json
$b=[Convert]::FromBase64String($s.os_crypt.encrypted_key)
$k=[Security.Cryptography.ProtectedData]::Unprotect($b[5..($b.Length-1)],$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($k)`;
  let key;
  try {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, timeout: 10000,
      env: { ...process.env, QUOTA_CLAUDE_LOCAL_STATE: path.join(dir, "Local State") },
    });
    key = Buffer.from(stdout.trim(), "base64");
    const blob = Buffer.from(config["oauth:tokenCacheV2"] ?? config["oauth:tokenCache"] ?? "", "base64");
    if (blob.subarray(0, 3).toString() !== "v10") throw Error("format");
    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(3, 15));
    decipher.setAuthTag(blob.subarray(-16));
    const cache = JSON.parse(Buffer.concat([decipher.update(blob.subarray(15, -16)), decipher.final()]));
    const entries = Object.entries(cache).filter(([id, v]) =>
      id.startsWith(`acct:${config.lastKnownAccountUuid}|`) &&
      id.includes(":https://api.anthropic.com:") &&
      id.includes("user:inference") && id.includes("user:profile") &&
      id.includes("user:sessions:claude_code") &&
      typeof v.token === "string" && v.expiresAt > Date.now() + 30000,
    );
    // Prefer Desktop's Code grant; never guess another signed-in account.
    const entry = entries.find(([id]) => id.includes("|a473d7bb-")) ?? entries[0];
    if (!entry) throw Error("expired");
    const org = entry[0].split("|")[1].split(":")[1];
    return { token: entry[1].token, accountId: config.lastKnownAccountUuid + ":" + org };
  } catch {
    throw Error("Claude Desktop credentials are unavailable or expired. Open Claude Code to renew its sign-in.");
  } finally {
    key?.fill(0);
  }
}

export function normalizeClaudeUsage(usage, accountId, now = Date.now()) {
  const window = (value, duration) => {
    // No window is open between a reset and the next request: the API then
    // returns nulls. That is a full quota, not a failed reading. A missing field
    // or a used window without a reset date is still rejected.
    if (value === null || (value && value.resets_at === null && (value.utilization === 0 || value.utilization === null)))
      return { remaining: 100, resetsAt: Math.round(now / 1000) + duration * 60, duration };
    const reset = value?.resets_at == null ? NaN : Date.parse(value.resets_at) / 1000;
    if (!Number.isFinite(value?.utilization) || value.utilization < 0 || value.utilization > 100 || !Number.isFinite(reset))
      throw Error("Claude's 5-hour or weekly quota window is unavailable.");
    return { remaining: 100 - value.utilization, resetsAt: reset, duration };
  };
  if (usage?.five_hour === null && usage.seven_day === null)
    throw Error("Claude's 5-hour or weekly quota window is unavailable.");
  return { five: window(usage.five_hour, 300), weekly: window(usage.seven_day, 10080), accountId, allowed: true, checkedAt: now };
}

export async function readClaudeQuota() {
  const credential = await desktopCredential();
  let response;
  try {
    response = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: "Bearer " + credential.token, "anthropic-beta": "oauth-2025-04-20" },
      redirect: "error", signal: AbortSignal.timeout(15000),
    });
  } catch { throw Error("Cannot read Claude quota. Check the network connection."); }
  if (!response.ok) {
    const error = Error(`Claude quota request failed (HTTP ${response.status}).`);
    error.status = response.status;
    error.retryAt = retryAfterDate(response.headers.get("retry-after"));
    await response.body?.cancel();
    throw error;
  }
  return normalizeClaudeUsage(await response.json(), credential.accountId);
}

export function retryAfterDate(value, now = Date.now()) {
  if (typeof value !== "string" || !value.trim()) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) && date > now ? date : null;
}
