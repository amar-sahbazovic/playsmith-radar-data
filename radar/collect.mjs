#!/usr/bin/env node
// Playsmith market radar: one polite snapshot of Roblox's charts + a watchlist.
// Reads only game-level public aggregates (players, visits, favorites, votes, chart rows).
// Never requests anything about users. Usage: node radar/collect.mjs [config.json]
import { mkdirSync, appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { loadConfig, toCsvRow, CSV_COLUMNS } from "./lib.mjs";

const config = loadConfig(process.argv[2] ?? "radar/config.json");
const sessionId = randomUUID();
const lastCall = new Map();
let requests = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  const host = new URL(url).host;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const wait = (lastCall.get(host) ?? 0) + config.requestSpacingMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall.set(host, Date.now());
    requests++;
    let res;
    try {
      res = await fetch(url, {
        headers: { "User-Agent": config.userAgent, Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(1000 * 2 ** attempt + Math.random() * 500);
      continue;
    }
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) {
      if (attempt === 3) throw new Error(`${res.status} after retries: ${url}`);
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000 : 1000 * 2 ** attempt + Math.random() * 500);
      continue;
    }
    const err = new Error(`${res.status}: ${url}`);
    err.status = res.status;
    throw err;
  }
}

const exploreUrl = (path, extra = {}) => {
  const q = new URLSearchParams({ sessionId, device: config.device, country: config.country, ...extra });
  return `https://apis.roblox.com/explore-api/v1/${path}?${q}`;
};

// Chart rows: shapes vary, so read defensively.
function chartRows(sort) {
  const games = Array.isArray(sort?.games) ? sort.games : [];
  return games
    .map((g) => ({
      universeId: Number(g.universeId ?? g.universe_id),
      sponsored: Boolean(g.isSponsored ?? g.is_sponsored ?? false),
    }))
    .filter((g) => Number.isFinite(g.universeId) && g.universeId > 0);
}

async function collectCharts() {
  const seen = new Map(); // universeId -> { sorts:Set, sponsored }
  const add = (sortId, rows) => {
    for (const r of rows) {
      const e = seen.get(r.universeId) ?? { sorts: new Set(), sponsored: false };
      e.sorts.add(sortId);
      e.sponsored ||= r.sponsored;
      seen.set(r.universeId, e);
    }
  };
  let sorts = [];
  try {
    const body = await getJson(exploreUrl("get-sorts"));
    sorts = Array.isArray(body?.sorts) ? body.sorts : [];
  } catch (err) {
    console.warn(`charts list unavailable (${err.message}); continuing with watchlist only`);
    return seen;
  }
  const wanted = new Set(config.sorts);
  for (const sort of sorts) {
    const id = sort.sortId ?? sort.topicId ?? sort.sortDisplayName;
    if (!id) continue;
    const isGenreTrending = config.includeGenreTrendingSorts && String(id).startsWith("trending-in-");
    if (!wanted.has(id) && !isGenreTrending) continue;
    let rows = chartRows(sort);
    if (!rows.length) {
      try {
        rows = chartRows(await getJson(exploreUrl("get-sort-content", { sortId: id })));
      } catch (err) {
        console.warn(`sort ${id} skipped (${err.message})`);
        continue;
      }
    }
    add(String(id), rows);
  }
  return seen;
}

async function details(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const body = await getJson(`https://games.roblox.com/v1/games?universeIds=${batch.join(",")}`);
    for (const g of body?.data ?? []) out.set(Number(g.id), g);
  }
  return out;
}

async function votes(ids) {
  const out = new Map();
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const body = await getJson(`https://games.roblox.com/v1/games/votes?universeIds=${batch.join(",")}`);
      for (const v of body?.data ?? []) out.set(Number(v.id), v);
    }
  } catch (err) {
    console.warn(`votes unavailable (${err.message}); continuing without them`);
  }
  return out;
}

async function main() {
  const dir = config.dataDir;
  mkdirSync(join(dir, "snapshots"), { recursive: true });
  const trackedPath = join(dir, "tracked.json");
  const tracked = existsSync(trackedPath) ? JSON.parse(readFileSync(trackedPath, "utf8")) : {};
  const now = new Date();
  const ts = now.toISOString().slice(0, 16) + "Z";

  const metaPath = join(dir, "meta.json");
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
  meta.placeToUniverse ??= {};

  const charts = await collectCharts();

  // CCU Check discovery (rising + found-early), every few hours, mapped from place IDs to universe IDs.
  const discovered = new Map(); // universeId -> via
  const cc = config.ccucheck;
  const dueCc = cc.enabled && (!meta.lastCcucheck ||
    now.getTime() - Date.parse(meta.lastCcucheck) >= cc.everyHours * 3600e3 - 5 * 60e3);
  if (dueCc) {
    const { discover } = await import("./ccucheck.mjs");
    const found = await discover(config);
    for (const f of found) {
      let uid = meta.placeToUniverse[f.placeId];
      if (!uid) {
        try {
          uid = Number((await getJson(`https://apis.roblox.com/universes/v1/places/${f.placeId}/universe`))?.universeId);
          if (uid > 0) meta.placeToUniverse[f.placeId] = uid;
        } catch (err) {
          console.warn(`place ${f.placeId} not mapped (${err.message})`);
          continue;
        }
      }
      if (uid > 0 && !discovered.has(uid)) discovered.set(uid, f.via);
    }
    if (found.length) meta.lastCcucheck = now.toISOString(); // retry next run if CCU Check was unreachable
    console.log(`CCU Check: ${found.length} listed, ${discovered.size} mapped`);
  }

  const cutoff = now.getTime() - config.keepTrackingDays * 86400e3;
  const keepEntry = ([, t]) => Date.parse(t.lastSeen) >= cutoff || (t.lastPlaying ?? 0) >= config.keepTrackingMinPlayers;
  for (const entry of Object.entries(tracked)) if (!keepEntry(entry)) delete tracked[entry[0]]; // prune
  const keep = Object.entries(tracked)
    .sort((a, b) => (b[1].lastPlaying ?? 0) - (a[1].lastPlaying ?? 0))
    .map(([id]) => Number(id));
  const ids = [...new Set([...config.watchlist.map(Number), ...charts.keys(), ...discovered.keys(), ...keep])]
    .slice(0, config.maxTracked);
  if (!ids.length) { console.log("nothing to track"); return; }

  const info = await details(ids);
  const vote = await votes(ids);
  // One file per run: git stores each snapshot once instead of re-saving a growing daily file every hour.
  const file = join(dir, "snapshots", `${ts.slice(0, 10)}T${ts.slice(11, 13)}${ts.slice(14, 16)}.csv`);
  if (!existsSync(file)) appendFileSync(file, CSV_COLUMNS.join(",") + "\n");
  let lines = "";
  for (const id of ids) {
    const g = info.get(id);
    if (!g) continue;
    const c = charts.get(id);
    const v = vote.get(id);
    lines += toCsvRow([
      ts, id, g.rootPlaceId, g.name, g.creator?.name, g.genre_l1 ?? g.genre, g.created, g.updated,
      g.playing, g.visits, g.favoritedCount, v?.upVotes, v?.downVotes,
      c ? [...c.sorts].join("|") : "", c?.sponsored ? 1 : 0,
    ]) + "\n";
    const t = tracked[id] ?? {};
    const seenNow = c || discovered.has(id) || config.watchlist.map(Number).includes(id);
    tracked[id] = {
      lastSeen: seenNow ? ts : (t.lastSeen ?? ts),
      lastPlaying: g.playing ?? 0,
      via: discovered.get(id) ?? t.via ?? (c ? "charts" : config.watchlist.map(Number).includes(id) ? "watchlist" : undefined),
    };
  }
  appendFileSync(file, lines);
  writeFileSync(trackedPath, JSON.stringify(tracked));
  writeFileSync(metaPath, JSON.stringify(meta));
  console.log(`snapshot ${ts}: ${info.size} games, ${requests} requests`);
}

main().catch((err) => {
  console.error(`radar collect failed: ${err.message}`);
  process.exitCode = 1;
});
