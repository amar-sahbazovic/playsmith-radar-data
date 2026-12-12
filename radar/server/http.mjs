// Polite HTTP client: per-host and global request spacing, Retry-After, circuit breaker per host.
// Uses node:https (CCU Check refuses Node's built-in fetch). The transport is injectable for tests.
import { request } from "node:https";

export class HttpError extends Error {
  constructor(status, url, retryAfter = null) {
    super(`${status} from ${new URL(url).host}${new URL(url).pathname}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export class BreakerOpen extends Error {
  constructor(host, until) {
    super(`${host} paused until ${new Date(until).toISOString()}`);
    this.host = host;
    this.until = until;
  }
}

export function httpsTransport(url, { method = "GET", headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, timeout: timeoutMs }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, header: (n) => res.headers[n.toLowerCase()], text }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const retryable = (s) => s === 429 || s >= 500;

export class Client {
  constructor({
    userAgent, globalPerMin = 60, perHostPerMin = {}, defaultPerHostPerMin = 30,
    transport = httpsTransport, clock = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    breakerAfter = 5, maxRetries = 2,
  }) {
    Object.assign(this, { userAgent, globalPerMin, perHostPerMin, defaultPerHostPerMin, transport, clock, sleep, breakerAfter, maxRetries });
    this.nextGlobal = 0;
    this.nextHost = new Map();
    this.breaker = new Map(); // host -> { streak, trips, openUntil }
    this.stats = new Map(); // host -> { ok, failed, codes: {} }
  }

  spacing(perMin) { return 60000 / perMin; }

  async waitTurn(host) {
    const b = this.breaker.get(host);
    if (b?.openUntil > this.clock()) throw new BreakerOpen(host, b.openUntil);
    const perHost = this.perHostPerMin[host] ?? this.defaultPerHostPerMin;
    const at = Math.max(this.nextGlobal, this.nextHost.get(host) ?? 0);
    const wait = at - this.clock();
    if (wait > 0) await this.sleep(wait);
    const now = this.clock();
    const jitter = () => 0.9 + Math.random() * 0.2;
    this.nextGlobal = now + this.spacing(this.globalPerMin) * jitter();
    this.nextHost.set(host, now + this.spacing(perHost) * jitter());
  }

  record(host, status) {
    const s = this.stats.get(host) ?? { ok: 0, failed: 0, codes: {} };
    if (status >= 200 && status < 300) s.ok++;
    else s.failed++;
    s.codes[status] = (s.codes[status] ?? 0) + 1;
    this.stats.set(host, s);
    const b = this.breaker.get(host) ?? { streak: 0, trips: 0, openUntil: 0 };
    if (retryable(status) || status === 0) {
      b.streak++;
      if (b.streak >= this.breakerAfter) {
        b.trips++;
        b.streak = 0;
        b.openUntil = this.clock() + Math.min(60, 2 ** b.trips) * 60000;
      }
    } else if (status < 400) {
      b.streak = 0;
      b.trips = 0;
    }
    this.breaker.set(host, b);
  }

  async getJson(url, { headers = {} } = {}) {
    const host = new URL(url).host;
    for (let attempt = 0; ; attempt++) {
      await this.waitTurn(host);
      let res;
      try {
        res = await this.transport(url, { headers: { "User-Agent": this.userAgent, Accept: "application/json", ...headers } });
      } catch (err) {
        this.record(host, 0);
        if (attempt >= this.maxRetries) throw err;
        await this.sleep(1000 * 2 ** (attempt + 1));
        continue;
      }
      this.record(host, res.status);
      if (res.status >= 200 && res.status < 300) {
        try { return JSON.parse(res.text); } catch { throw new HttpError(502, url); }
      }
      const ra = Number(res.header?.("retry-after"));
      const retryAfter = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) : null;
      if (retryable(res.status) && attempt < this.maxRetries) {
        await this.sleep(retryAfter ? retryAfter * 1000 : 1000 * 2 ** (attempt + 1));
        continue;
      }
      throw new HttpError(res.status, url, retryAfter);
    }
  }

  health() {
    const out = {};
    for (const [host, s] of this.stats) {
      const b = this.breaker.get(host);
      out[host] = { ...s, pausedUntil: b?.openUntil > this.clock() ? new Date(b.openUntil).toISOString() : null };
    }
    return out;
  }
}

// Collect every universe ID in a JSON payload of unknown shape (sorts, search, recommendations).
export function universeIdsIn(json, { withRank = false } = {}) {
  const out = [];
  const seen = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== "object") return;
    const id = Number(v.universeId ?? v.universe_id);
    if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(withRank ? { uid: id, sponsored: Boolean(v.isSponsored ?? v.is_sponsored ?? v.isAd ?? false), placeId: Number(v.rootPlaceId ?? v.placeId) || null } : id);
    }
    for (const k of Object.keys(v)) if (v[k] && typeof v[k] === "object") walk(v[k]);
  };
  walk(json);
  return out;
}
