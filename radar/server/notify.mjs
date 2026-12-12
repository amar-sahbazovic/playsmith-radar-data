// Alerts (kept in the export as alerts.json, and optionally sent to Discord) and publishing the export folder to the
// private data repo.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { httpsTransport } from "./http.mjs";

export function alertLines(built, db, now, lastReport, cfg) {
  const a = cfg.alerts;
  const lines = [];
  for (const f of built.fresh) {
    if (a.labels.includes(f.label)) lines.push(`🚀 **${f.label}**: ${f.name} · ${Math.round(f.dayMedian ?? 0).toLocaleString("en-US")} players · https://www.roblox.com/games/${f.rootPlaceId ?? ""}`);
  }
  const since = lastReport ?? now - 3600;
  const watched = db.prepare(`SELECT e.type, e.text, g.name, g.place_id FROM events e JOIN games g ON g.uid = e.uid
    WHERE g.watch = 1 AND e.t > ? AND e.type != 'drop-alert' ORDER BY e.t`).all(since);
  for (const e of watched) lines.push(`👀 ${e.name}: ${e.type} ${e.text ?? ""}`);
  // A drop is judged on complete days, so it would match every hourly report that day: alert once per game per day.
  const sent = db.prepare("SELECT 1 FROM events WHERE uid = ? AND type = 'drop-alert' AND value = ? LIMIT 1");
  const log = db.prepare("INSERT INTO events (t, uid, type, value, text) VALUES (?, ?, 'drop-alert', ?, ?)");
  for (const f of built.feats) {
    if (f.watch && f.growth1d !== null && f.growth1d <= 1 - a.dropPercent / 100 && f.currentDay && f.currentDay >= now - 2 * 86400
        && !sent.get(f.universeId, f.currentDay)) {
      const text = `fell ${Math.round((1 - f.growth1d) * 100)}% day over day`;
      log.run(now, f.universeId, f.currentDay, text);
      lines.push(`📉 ${f.name} ${text}`);
    }
  }
  return lines;
}

// Keep a rolling window of alerts in export/alerts.json, so Playsmith (status, digest, MCP resources) sees them without
// Discord. Each entry: { at: ISO time, text }. Older than keepDays is dropped.
export function recordAlerts(dir, lines, now, keepDays = 14) {
  const file = join(dir, "alerts.json");
  let alerts = [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(parsed?.alerts)) alerts = parsed.alerts;
  } catch { /* first run or unreadable: start fresh */ }
  const cutoff = (now - keepDays * 86400) * 1000;
  const at = new Date(now * 1000).toISOString();
  alerts = alerts.filter((a) => typeof a?.at === "string" && Date.parse(a.at) >= cutoff);
  for (const text of lines) alerts.push({ at, text });
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ keepDays, alerts }, null, 2));
  return alerts.length;
}

export async function sendDiscord(webhookUrl, lines, transport = httpsTransport) {
  if (!webhookUrl || !lines.length) return 0;
  let sent = 0;
  for (let i = 0; i < lines.length; i += 15) {
    const body = JSON.stringify({ content: lines.slice(i, i + 15).join("\n").slice(0, 1900), allowed_mentions: { parse: [] } });
    const res = await transport(webhookUrl, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, body });
    if (res.status >= 200 && res.status < 300) sent++;
  }
  return sent;
}

// Commit and push the export folder. Uses whatever git credentials the box has (a deploy key scoped to the data repo).
export function publish(repoDir, branch, message) {
  if (!repoDir || !existsSync(repoDir)) return "skipped: no repo";
  const git = (...args) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", timeout: 120000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("add", "-A", "export");
  if (!git("status", "--porcelain", "export")) return "nothing to publish";
  git("-c", "user.name=playsmith-radar", "-c", "user.email=radar@localhost", "commit", "-q", "-m", message);
  try {
    git("pull", "-q", "--rebase", "origin", branch);
  } catch { /* first push or offline: the push below reports the problem */ }
  git("push", "-q", "origin", `HEAD:${branch}`);
  return "pushed";
}
