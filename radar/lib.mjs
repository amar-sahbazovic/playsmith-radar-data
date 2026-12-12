// Shared helpers for the Playsmith market radar. No dependencies (Node 20+).
import { readFileSync, existsSync } from "node:fs";

export const CSV_COLUMNS = [
  "ts", "universeId", "rootPlaceId", "name", "creator", "genre", "created", "updated",
  "playing", "visits", "favorites", "upVotes", "downVotes", "sorts", "sponsored",
];

export function loadConfig(path) {
  const defaults = {
    userAgent: "PlaysmithRadar/0.1 (private market research; contact: set-your-email)",
    device: "computer",
    country: "all",
    sorts: ["top-trending", "up-and-coming", "top-playing-now"],
    includeGenreTrendingSorts: true,
    watchlist: [],
    keepTrackingDays: 30,
    keepTrackingMinPlayers: 100,
    maxTracked: 400,
    requestSpacingMs: 1100,
    dataDir: "data",
    // Optional: CCU Check's documented API feeds its rising and found-early lists into tracking.
    // Works without a key (60 requests/hour per IP); set CCUCHECK_API_KEY for the free key's limits.
    ccucheck: {
      enabled: true, everyHours: 6, risingMinPlayers: 100, risingLimit: 100, foundEarlyLimit: 25,
    }, // history backfill lives in the server edition (server/), which has a database to keep it in
    compactAfterDays: 40,
    report: {
      lookbackDays: 35,
      minReadingsPerDay: 12, // a day counts once it has this many snapshots (hourly runs → 24)
      breakoutMaxAgeDays: 30,
      freshMaxAgeDays: 14,
      breakoutMinPlayers: 500,
      risingMinPlayers: 200,
      risingGrowth7d: 1.5,
      breakoutGrowth7d: 2,
      sustainedDays: 3,
      fadingStayingPower: 0.4,
      fadingMinPeak: 1000,
      fadingDaysSincePeak: 7,
      resurgenceMinAgeDays: 60,
      resurgenceMultiple: 2,
      openingMaxAgeDays: 180,
      openingMinDaysSinceUpdate: 21,
      waveMaxAgeDays: 60,
      waveMinGames: 2,
      top: 15,
    },
  };
  if (!path || !existsSync(path)) return defaults;
  const user = JSON.parse(readFileSync(path, "utf8"));
  return {
    ...defaults, ...user,
    ccucheck: { ...defaults.ccucheck, ...(user.ccucheck ?? {}) },
    report: { ...defaults.report, ...(user.report ?? {}) },
  };
}

// RFC 4180 CSV
export function toCsvRow(values) {
  return values
    .map((v) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(",");
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).filter((r) => r.length === header.length).map((r) =>
    Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

export const num = (v) => (v === "" || v === undefined || v === null ? null : Number(v));

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const STOP = new Set([
  "the", "a", "an", "of", "and", "in", "on", "to", "for", "with", "my", "your", "game",
  "roblox", "new", "update", "upd", "event", "free", "beta", "alpha", "x2", "2x", "vs", "or",
]);

// Theme words from a game title: drops [UPDATE]-style tags, emoji and filler.
export function titleTokens(name) {
  return [...new Set(
    String(name ?? "")
      .toLowerCase()
      .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, " ")
      .replace(/[^a-z0-9' ]+/g, " ")
      .split(/\s+/)
      .map((w) => w.replace(/^'+|'+$/g, "").replace(/'s$/, ""))
      .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)),
  )];
}

export const dayKey = (ts) => String(ts).slice(0, 10);
