// Optional discovery feed from CCU Check's documented read-only API (https://ccucheck.com/docs).
// It refuses Node's built-in fetch, so this uses node:https. Keys go in a header, never the URL.
import { request } from "node:https";

function getJson(url, { userAgent, key, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const headers = { "User-Agent": userAgent, Accept: "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const req = request(url, { headers, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`${res.statusCode} from ${new URL(url).pathname}`));
        }
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

const placeIdOf = (row) => Number(row?.place_id ?? row?.placeId ?? row?.root_place_id);

// Returns [{ placeId, via, name }] from /rising (7-day) and /found-early.
export async function discover(cfg, { key = process.env.CCUCHECK_API_KEY, get = getJson } = {}) {
  const base = "https://ccucheck.com/api/v1";
  const c = cfg.ccucheck;
  const opts = { userAgent: cfg.userAgent, key };
  const out = [];
  const pull = async (path, via) => {
    try {
      const body = await get(`${base}${path}`, opts);
      for (const row of body?.data ?? []) {
        const placeId = placeIdOf(row);
        if (Number.isFinite(placeId) && placeId > 0) out.push({ placeId, via, name: row.name });
      }
    } catch (err) {
      console.warn(`CCU Check ${via} unavailable (${err.message}); continuing without it`);
    }
  };
  await pull(`/rising?period=week&direction=rising&min_players=${c.risingMinPlayers}&limit=${c.risingLimit}`, "ccucheck-rising");
  await pull(`/found-early?limit=${key ? c.foundEarlyLimit : 10}`, "ccucheck-found-early");
  return out;
}
