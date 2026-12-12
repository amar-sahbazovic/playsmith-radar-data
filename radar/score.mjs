#!/usr/bin/env node
// Turns radar snapshots into signals, labels and theme waves, and writes report.md + radar.json.
// Usage: node radar/score.mjs [config.json]
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, parseCsv, toCsvRow, num, median, titleTokens, dayKey } from "./lib.mjs";
import { recordAlerts } from "./server/notify.mjs";

export function loadSnapshots(dir, lookbackDays, now = new Date()) {
  const snapDir = join(dir, "snapshots");
  if (!existsSync(snapDir)) return [];
  const from = new Date(now.getTime() - lookbackDays * 86400e3).toISOString().slice(0, 10);
  return readdirSync(snapDir)
    .filter((f) => f.endsWith(".csv") && f.slice(0, 10) >= from)
    .sort()
    .flatMap((f) => parseCsv(readFileSync(join(snapDir, f), "utf8")));
}

const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400e3;

export function analyze(rows, cfg, now = new Date()) {
  const r = cfg.report;
  const byGame = new Map();
  for (const row of rows) {
    const id = row.universeId;
    if (!byGame.has(id)) byGame.set(id, []);
    byGame.get(id).push(row);
  }
  const today = now.toISOString().slice(0, 10);
  const games = [];
  for (const [id, list] of byGame) {
    list.sort((a, b) => a.ts.localeCompare(b.ts));
    const last = list[list.length - 1];
    const days = new Map();
    for (const row of list) {
      const k = dayKey(row.ts);
      if (!days.has(k)) days.set(k, []);
      days.get(k).push(num(row.playing));
    }
    // Only complete days count: today's partial day (and thin days) would compare a slice of the
    // daily player cycle with whole days and bias every growth number by time of day.
    const daily = [...days.entries()]
      .map(([day, v]) => ({ day, median: median(v), readings: v.length }))
      .filter((d) => d.day < today && d.readings >= r.minReadingsPerDay)
      .sort((a, b) => a.day.localeCompare(b.day));
    const cur = daily[daily.length - 1] ?? { day: null, median: null };
    const dayAgo = (n) => {
      if (!cur.day) return null;
      const target = new Date(Date.parse(cur.day) - n * 86400e3).toISOString().slice(0, 10);
      const older = daily.filter((d) => d.day <= target);
      return older.length ? older[older.length - 1] : null;
    };
    const d1 = dayAgo(1);
    const d7 = dayAgo(7);
    const ratio = (a, b) => (a && b && b.median > 0 ? a.median / b.median : null);
    let sustained = 0;
    for (let i = daily.length - 1; i > 0 && daily[i].median > daily[i - 1].median; i--) sustained++;
    const peak = daily.reduce((best, d) => (d.median > (best?.median ?? -1) ? d : best), null);
    // Week-over-week average (CCU Check's method) once two full weeks exist.
    const lastWeek = daily.slice(-7).map((d) => d.median);
    const prevWeek = daily.slice(-14, -7).map((d) => d.median);
    const avg = (v) => v.reduce((s, x) => s + x, 0) / v.length;
    const weekOverWeek = daily.length >= 14 && avg(prevWeek) > 0 ? avg(lastWeek) / avg(prevWeek) : null;
    const prior = daily.slice(-15, -1).map((d) => d.median);
    const visits = num(last.visits);
    const favorites = num(last.favorites);
    const up = num(last.upVotes);
    const down = num(last.downVotes);
    const chartRows = list.filter((x) => x.sorts);
    const g = {
      universeId: Number(id),
      rootPlaceId: num(last.rootPlaceId),
      name: last.name,
      creator: last.creator,
      genre: last.genre,
      ageDays: last.created ? Math.floor(daysBetween(last.created, now.toISOString())) : null,
      daysSinceUpdate: last.updated ? Math.floor(daysBetween(last.updated, now.toISOString())) : null,
      playingNow: num(last.playing),
      dayMedian: cur.median, // median players on the last complete UTC day
      currentDay: cur.day,
      weekOverWeek,
      growth1d: ratio(cur, d1),
      growth7d: ratio(cur, d7),
      sustainedDays: sustained,
      peakMedian: peak?.median ?? null,
      daysSincePeak: peak ? Math.round(daysBetween(peak.day, cur.day)) : null,
      stayingPower: peak?.median > 0 ? cur.median / peak.median : null,
      priorMedian: median(prior),
      favPer1kVisits: visits > 0 && favorites !== null ? (favorites / visits) * 1000 : null,
      likeRatio: up !== null && down !== null && up + down > 0 ? up / (up + down) : null,
      chartDays: new Set(chartRows.map((x) => dayKey(x.ts))).size,
      sorts: [...new Set(chartRows.flatMap((x) => x.sorts.split("|")))],
      sponsoredShare: chartRows.length ? chartRows.filter((x) => x.sponsored === "1").length / chartRows.length : 0,
      historyDays: daily.length,
      stale: daysBetween(last.ts, now.toISOString()) > 2,
      tokens: titleTokens(last.name),
    };
    g.labels = label(g, r);
    games.push(g);
  }
  const waves = findWaves(games, r);
  return { generatedAt: now.toISOString(), games, waves };
}

export function label(g, r) {
  const labels = [];
  if (g.stale || g.historyDays < 2) return labels;
  const young = g.ageDays !== null && g.ageDays <= r.breakoutMaxAgeDays;
  const climbing = (g.growth7d ?? 0) >= r.breakoutGrowth7d || g.sustainedDays >= r.sustainedDays;
  if (young && g.dayMedian >= r.breakoutMinPlayers && climbing) {
    labels.push(g.ageDays <= r.freshMaxAgeDays ? "fresh-launch-breakout" : "launch-breakout");
  }
  if ((g.growth7d ?? 0) >= r.risingGrowth7d && g.sustainedDays >= r.sustainedDays && g.dayMedian >= r.risingMinPlayers) {
    labels.push("rising");
  }
  if (g.ageDays !== null && g.ageDays >= r.resurgenceMinAgeDays && g.priorMedian > 0 &&
      g.dayMedian >= r.resurgenceMultiple * g.priorMedian && g.dayMedian >= r.breakoutMinPlayers) {
    labels.push("resurgence");
  }
  if (g.peakMedian >= r.fadingMinPeak && g.stayingPower !== null && g.stayingPower < r.fadingStayingPower &&
      g.daysSincePeak >= r.fadingDaysSincePeak) {
    labels.push("fading");
  }
  // An "opening": demand is holding but the developer has stopped updating.
  if (g.ageDays !== null && g.ageDays <= r.openingMaxAgeDays && g.daysSinceUpdate !== null &&
      g.daysSinceUpdate >= r.openingMinDaysSinceUpdate && g.dayMedian >= r.risingMinPlayers &&
      (g.growth7d ?? 0) >= 1 && !labels.includes("fading")) {
    labels.push("opening");
  }
  if (labels.length && g.sponsoredShare > 0.5) labels.push("mostly-sponsored");
  return labels;
}

const UP = new Set(["fresh-launch-breakout", "launch-breakout", "rising", "resurgence"]);

export function waveStage(entrants) {
  if (entrants >= 10) return "crowded";
  if (entrants >= 7) return "late-rising";
  if (entrants >= 3) return "rising";
  return "spark";
}

export function findWaves(games, r) {
  const young = games.filter((g) => g.ageDays !== null && g.ageDays <= r.waveMaxAgeDays);
  const risingYoung = young.filter((g) => g.labels.some((l) => UP.has(l)));
  const byToken = new Map();
  for (const g of risingYoung) for (const t of g.tokens) {
    if (!byToken.has(t)) byToken.set(t, []);
    byToken.get(t).push(g);
  }
  const waves = [];
  for (const [token, rising] of byToken) {
    if (rising.length < r.waveMinGames) continue;
    const all = young.filter((g) => g.tokens.includes(token));
    const leader = [...rising].sort((a, b) => b.dayMedian - a.dayMedian)[0];
    const entrantsThisWeek = all.filter((g) => g.ageDays <= 7).length;
    const fading = leader.labels.includes("fading");
    waves.push({
      theme: token,
      stage: fading ? "fading" : waveStage(all.length),
      youngGames: all.length,
      risingGames: rising.length,
      newThisWeek: entrantsThisWeek,
      combinedPlayers: Math.round(all.reduce((s, g) => s + (g.dayMedian ?? 0), 0)),
      leader: { name: leader.name, universeId: leader.universeId, players: leader.dayMedian, stayingPower: leader.stayingPower },
      genres: [...new Set(all.map((g) => g.genre).filter(Boolean))],
      games: all.map((g) => ({ name: g.name, universeId: g.universeId, players: g.dayMedian, ageDays: g.ageDays })),
    });
  }
  // A wave shared by the same games under two words (e.g. "snow" + "fight") is reported once.
  waves.sort((a, b) => b.risingGames - a.risingGames || b.combinedPlayers - a.combinedPlayers);
  const seen = new Set();
  return waves.filter((w) => {
    const key = w.games.map((g) => g.universeId).sort().join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}


// Roll hourly snapshot files older than `afterDays` into one row per game per day
// (data/daily/YYYY-MM.csv) and delete them, so the repo stays small.
export const DAILY_COLUMNS = ["day", "universeId", "name", "genre", "created", "medianPlaying", "maxPlaying", "readings", "visits", "favorites"];
export function compact(dir, afterDays, now = new Date()) {
  const snapDir = join(dir, "snapshots");
  if (!existsSync(snapDir)) return 0;
  const before = new Date(now.getTime() - afterDays * 86400e3).toISOString().slice(0, 10);
  let rolled = 0;
  const byDay = new Map(); // "YYYY-MM-DD" -> snapshot files from that day (per-run or legacy daily files)
  for (const f of readdirSync(snapDir).filter((x) => x.endsWith(".csv") && x.slice(0, 10) < before)) {
    if (!byDay.has(f.slice(0, 10))) byDay.set(f.slice(0, 10), []);
    byDay.get(f.slice(0, 10)).push(f);
  }
  for (const [d, files] of [...byDay.entries()].sort()) {
    const rows = files.sort().flatMap((f) => parseCsv(readFileSync(join(snapDir, f), "utf8")));
    const byGame = new Map();
    for (const r of rows) {
      if (!byGame.has(r.universeId)) byGame.set(r.universeId, []);
      byGame.get(r.universeId).push(r);
    }
    const monthFile = join(dir, "daily", `${d.slice(0, 7)}.csv`);
    mkdirSync(join(dir, "daily"), { recursive: true });
    if (!existsSync(monthFile)) appendFileSync(monthFile, DAILY_COLUMNS.join(",") + "\n");
    let out = "";
    for (const [id, list] of byGame) {
      const p = list.map((r) => num(r.playing)).filter(Number.isFinite);
      const last = list[list.length - 1];
      out += toCsvRow([d, id, last.name, last.genre, last.created, median(p), p.length ? Math.max(...p) : "", p.length, last.visits, last.favorites]) + "\n";
    }
    appendFileSync(monthFile, out);
    for (const f of files) unlinkSync(join(snapDir, f));
    rolled++;
  }
  return rolled;
}

const UP_LABELS = ["fresh-launch-breakout", "launch-breakout", "rising", "resurgence", "opening"];
// Games that gained an up label since the previous report.
export function newSince(previous, result) {
  const before = new Map((previous?.games ?? []).map((g) => [g.universeId, new Set(g.labels)]));
  return result.games.filter((g) => g.labels.some((l) => UP_LABELS.includes(l) && !before.get(g.universeId)?.has(l)));
}

const pct = (x) => (x === null || x === undefined ? "–" : `${Math.round(x * 100)}%`);
const times = (x) => (x === null || x === undefined ? "–" : `${x.toFixed(1)}×`);
const n = (x) => (x === null || x === undefined ? "–" : Math.round(x).toLocaleString("en-US"));
const link = (g) => `[${g.name}](https://www.roblox.com/games/${g.rootPlaceId ?? ""})`;

export function report(result, cfg, fresh = []) {
  const r = cfg.report;
  const up = result.games.filter((g) => g.labels.some((l) => UP.has(l)))
    .sort((a, b) => (b.growth7d ?? 0) - (a.growth7d ?? 0)).slice(0, r.top);
  const fading = result.games.filter((g) => g.labels.includes("fading"))
    .sort((a, b) => (b.peakMedian ?? 0) - (a.peakMedian ?? 0)).slice(0, 10);
  const lines = [
    `# Market radar, ${result.generatedAt.slice(0, 16)}Z`,
    "",
    `Source: Playsmith radar snapshots (Roblox public charts + watchlist), ${result.games.length} games tracked. Player numbers are medians of the last complete UTC day. Cross-check before deciding (skill \`trends\`).`,
    "",
    "## New since the last report",
    "",
    ...(fresh.length ? fresh.slice(0, 15).map((g) => `- ${link(g)}: ${g.labels.join(", ")} · ${n(g.dayMedian)} players${g.via ? ` · found via ${g.via}` : ""}`) : ["- nothing new"]),
    "",
    "## Waves (themes several young games are rising on)",
    "",
  ];
  if (!result.waves.length) lines.push("None yet. Waves need several days of history.", "");
  for (const w of result.waves) {
    lines.push(`- **${w.theme}** · ${w.stage} · ${w.risingGames} rising of ${w.youngGames} young games · ${w.newThisWeek} new this week · ${n(w.combinedPlayers)} players · leader ${w.leader.name} (${n(w.leader.players)}, staying power ${pct(w.leader.stayingPower)})${w.genres.length ? ` · ${w.genres.join(", ")}` : ""}`);
  }
  lines.push("", "## Rising and breakout games", "",
    "| Game | Labels | Age (d) | Players | 7d | Week/week | Climb days | Fav/1k visits | Like % | Chart days | Found via |",
    "|---|---|---|---|---|---|---|---|---|---|---|");
  for (const g of up) {
    lines.push(`| ${link(g)} | ${g.labels.join(", ")} | ${g.ageDays ?? "–"} | ${n(g.dayMedian)} | ${times(g.growth7d)} | ${times(g.weekOverWeek)} | ${g.sustainedDays} | ${g.favPer1kVisits?.toFixed(1) ?? "–"} | ${pct(g.likeRatio)} | ${g.chartDays} | ${g.via ?? "–"} |`);
  }
  if (!up.length) lines.push("| none yet | | | | | | | | | | |");
  const openings = result.games.filter((g) => g.labels.includes("opening"))
    .sort((a, b) => b.dayMedian - a.dayMedian).slice(0, 10);
  lines.push("", "## Openings (demand holding, developer inactive)", "");
  for (const g of openings) lines.push(`- ${link(g)}: ${n(g.dayMedian)} players, ${g.ageDays} days old, no update for ${g.daysSinceUpdate} days, 7d ${times(g.growth7d)}`);
  if (!openings.length) lines.push("- none");
  lines.push("", "## Fading (big peaks that didn't hold)", "");
  for (const g of fading) lines.push(`- ${link(g)}: peak ${n(g.peakMedian)}, now ${n(g.dayMedian)} (${pct(g.stayingPower)}), ${g.daysSincePeak} days since peak`);
  if (!fading.length) lines.push("- none");
  lines.push("", "Labels are hypotheses from public numbers. CCU isn't revenue; sponsored chart slots are discounted.");
  return lines.join("\n") + "\n";
}

// The same files the server edition exports, so Playsmith (chat resources, status line, weekly digest) reads Lite and
// the server the same way. Columns are the server's names; Lite simply has fewer of them.
const LITE_COLUMNS = ["universeId", "rootPlaceId", "name", "genre", "labels", "ageDays", "daysSinceUpdate", "dayMedian", "growth1d", "growth7d",
  "weekOverWeek", "sustainedDays", "stayingPower", "favPer1kVisits", "likeRatio", "chartDays", "via"];
const gameCsv = (games) => [LITE_COLUMNS.join(","), ...games.map((g) => toCsvRow(LITE_COLUMNS.map((c) => {
  const v = c === "labels" ? g.labels.join("|") : g[c];
  return typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 1000) / 1000 : v ?? "";
})))].join("\n") + "\n";

export function alertLine(g) {
  const label = g.labels.find((l) => UP_LABELS.includes(l)) ?? g.labels[0];
  return `🚀 **${label}**: ${g.name} · ${Math.round(g.dayMedian ?? 0).toLocaleString("en-US")} players · https://www.roblox.com/games/${g.rootPlaceId ?? ""}`;
}

export function writePlaysmithFiles(dir, result, fresh, now = new Date()) {
  const up = result.games.filter((g) => g.labels.some((l) => UP.has(l))).sort((a, b) => (b.growth7d ?? 0) - (a.growth7d ?? 0));
  const movers = result.games.filter((g) => (g.dayMedian ?? 0) >= 100 && g.weekOverWeek).sort((a, b) => b.weekOverWeek - a.weekOverWeek).slice(0, 300);
  writeFileSync(join(dir, "candidates.csv"), gameCsv(up));
  writeFileSync(join(dir, "movers.csv"), gameCsv(movers));
  writeFileSync(join(dir, "waves.csv"), ["theme,stage,risingGames,youngGames,newThisWeek,combinedPlayers,leader,genres",
    ...result.waves.map((w) => toCsvRow([w.theme, w.stage, w.risingGames, w.youngGames, w.newThisWeek, w.combinedPlayers, w.leader.name, w.genres.join("|")]))].join("\n") + "\n");
  writeFileSync(join(dir, "status.json"), JSON.stringify({ edition: "lite", generatedAt: result.generatedAt ?? now.toISOString(), games: result.games.length, candidates: up.length, waves: result.waves.length }, null, 2));
  recordAlerts(dir, fresh.map(alertLine), Math.floor(now.getTime() / 1000));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig(process.argv[2] ?? "radar/config.json");
  const rolled = compact(cfg.dataDir, cfg.compactAfterDays);
  const rows = loadSnapshots(cfg.dataDir, cfg.report.lookbackDays);
  const result = analyze(rows, cfg);
  const trackedPath = join(cfg.dataDir, "tracked.json");
  const tracked = existsSync(trackedPath) ? JSON.parse(readFileSync(trackedPath, "utf8")) : {};
  for (const g of result.games) g.via = tracked[g.universeId]?.via;
  const radarPath = join(cfg.dataDir, "radar.json");
  const previous = existsSync(radarPath) ? JSON.parse(readFileSync(radarPath, "utf8")) : null;
  const fresh = newSince(previous, result);
  writeFileSync(radarPath, JSON.stringify(result, null, 1));
  writeFileSync(join(cfg.dataDir, "report.md"), report(result, cfg, fresh));
  writePlaysmithFiles(cfg.dataDir, result, fresh);
  console.log(`scored ${result.games.length} games, ${result.waves.length} waves, ${fresh.length} new${rolled ? `, compacted ${rolled} day files` : ""}`);
}
