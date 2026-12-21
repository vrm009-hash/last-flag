import { DurableObject } from "cloudflare:workers";

const CODES = ("IN PK AF AL DZ AD AO AG AR AM AU AT AZ BS BH BD BB BY BE BZ BJ BT BO BA BW BR BN BG BF BI CV KH CM CA CF TD CL CN CO KM CG CD CR CI HR CU CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET FJ FI FR GA GM GE DE GH GR GD GT GN GW GY HT HN HU IS ID IR IQ IE IL IT JM JP JO KZ KE KI KW KG LA LV LB LS LR LY LI LT LU MG MW MY MV ML MT MH MR MU MX FM MD MC MN ME MA MZ MM NA NR NP NL NZ NI NE NG KP MK NO OM PW PA PG PY PE PH PL PT QA RO RU RW KN LC VC WS SM ST SA SN RS SC SL SG SK SI SB SO ZA KR SS ES LK SD SR SE CH SY TJ TZ TH TL TG TO TT TN TR TM TV UG UA AE GB US UY UZ VU VE VN YE ZM ZW VA PS").split(" ");

const today = () => new Date().toISOString().slice(0, 10);
const json = (d, status = 200) => Response.json(d, { status, headers: { "cache-control": "no-store" } });
let cache = { at: 0, data: null };

export class Arena extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.seen = new Map(); this.last = new Map(); this.pruned = 0;
    this.sql.exec("CREATE TABLE IF NOT EXISTS reacts(n INTEGER PRIMARY KEY AUTOINCREMENT, e TEXT, cc TEXT)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS voters(id TEXT PRIMARY KEY, pick TEXT);
      CREATE TABLE IF NOT EXISTS ips(ip TEXT PRIMARY KEY, n INTEGER);
      CREATE TABLE IF NOT EXISTS origins(cc TEXT, pick TEXT, n INTEGER, PRIMARY KEY(cc,pick));
      CREATE TABLE IF NOT EXISTS spots(lat INTEGER, lon INTEGER, pick TEXT, n INTEGER, PRIMARY KEY(lat,lon,pick));`);
  }
  async load() {
    let s = await this.ctx.storage.get("s");
    const day = today();
    if (s && s.day === day) return s;
    if (!s) {
      const rest = CODES.slice(2);
      for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }
      s = { day, queue: ["IN", "PK", ...rest], history: [] };
    } else if (s.queue.length > 1) {
      const [a, b] = s.queue;
      const t = this.totals(a, b);
      // A day with no votes is replayed. A tie is settled by coin toss.
      if (t[a] + t[b] > 0) {
        const win = t[a] === t[b] ? [a, b][Math.random() < 0.5 ? 0 : 1] : t[a] > t[b] ? a : b;
        const away = p => this.sql.exec("SELECT COALESCE(SUM(n),0) n FROM origins WHERE pick=? AND cc NOT IN (?,?)", p, a, b).one().n;
        const countries = this.sql.exec("SELECT COUNT(DISTINCT cc) n FROM origins").one().n;
        s.history.push({ day: s.day, a, b, va: t[a], vb: t[b], xa: away(a), xb: away(b), countries, win });
        s.queue = [...s.queue.slice(2), win];
      }
      for (const n of ["voters", "ips", "origins", "spots", "reacts"]) this.sql.exec(`DELETE FROM ${n}`);
    }
    s.day = day;
    await this.ctx.storage.put("s", s);
    return s;
  }
  totals(a, b) {
    const t = { [a]: 0, [b]: 0 };
    for (const r of this.sql.exec("SELECT pick, SUM(n) n FROM origins GROUP BY pick")) t[r.pick] = r.n;
    return t;
  }
  async state() {
    const s = await this.ctx.blockConcurrencyWhile(() => this.load());
    const [a, b] = s.queue;
    return {
      day: s.day, number: s.history.length + 1, a, b: b || null, left: s.queue.length,
      totals: b ? this.totals(a, b) : {},
      origins: this.sql.exec("SELECT cc, SUM(CASE WHEN pick=? THEN n ELSE 0 END) va, SUM(CASE WHEN pick=? THEN n ELSE 0 END) vb FROM origins GROUP BY cc ORDER BY SUM(n) DESC", a, b || a).toArray(),
      spots: this.sql.exec("SELECT lat, lon, pick, n FROM spots ORDER BY n DESC LIMIT 800").toArray(),
      history: s.history.slice(-30).reverse(),
      feed: this.sql.exec("SELECT e, cc FROM reacts ORDER BY n DESC LIMIT 8").toArray()
    };
  }
  ping(id) {
    const now = Date.now();
    this.seen.set(id, now);
    if (now - this.pruned > 10000) {
      this.pruned = now;
      for (const [k, t] of this.seen) if (now - t > 90000) this.seen.delete(k);
    }
    return this.seen.size;
  }
  react(id, e, cc) {
    if (!this.sql.exec("SELECT 1 FROM voters WHERE id=?", id).toArray().length) return { error: "Vote first, then react." };
    if (Date.now() - (this.last.get(id) || 0) < 10000) return { error: "Wait a few seconds before reacting again." };
    this.last.set(id, Date.now());
    this.sql.exec("INSERT INTO reacts(e,cc) VALUES(?,?)", e, cc);
    this.sql.exec("DELETE FROM reacts WHERE n <= (SELECT MAX(n) FROM reacts) - 50");
    return { ok: true };
  }
  async vote({ day, pick, id, ip, cc, lat, lon }) {
    const s = await this.ctx.blockConcurrencyWhile(() => this.load());
    if (day !== s.day) return { error: "A new day has started. Refresh the page." };
    if (s.queue.length < 2 || !s.queue.slice(0, 2).includes(pick)) return { error: "That country is not in today's match." };
    const old = this.sql.exec("SELECT pick FROM voters WHERE id=?", id).toArray()[0];
    if (old) return { error: "You already voted today.", pick: old.pick };
    const seen = this.sql.exec("SELECT n FROM ips WHERE ip=?", ip).toArray()[0];
    if (seen && seen.n >= 50) return { error: "Too many votes from this network today." };
    this.sql.exec("INSERT INTO voters VALUES(?,?)", id, pick);
    this.sql.exec("INSERT INTO ips VALUES(?,1) ON CONFLICT(ip) DO UPDATE SET n=n+1", ip);
    this.sql.exec("INSERT INTO origins VALUES(?,?,1) ON CONFLICT(cc,pick) DO UPDATE SET n=n+1", cc, pick);
    if (lat !== null) this.sql.exec("INSERT INTO spots VALUES(?,?,?,1) ON CONFLICT(lat,lon,pick) DO UPDATE SET n=n+1", lat, lon, pick);
    return { ok: true };
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const arena = env.ARENA.get(env.ARENA.idFromName("main"));
    if (url.pathname === "/api/state" && req.method === "GET") {
      // Short in-memory cache absorbs read spikes.
      if (Date.now() - cache.at > 3000 || cache.data?.day !== today()) cache = { at: Date.now(), data: await arena.state() };
      return json({ ...cache.data, sitekey: env.TURNSTILE_SECRET ? env.TURNSTILE_SITEKEY : null });
    }
    if (url.pathname === "/api/vote" && req.method === "POST") {
      if (req.headers.get("origin") !== url.origin) return json({ error: "Vote from the website." }, 403);
      let body;
      try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
      if (typeof body?.day !== "string" || typeof body?.pick !== "string") return json({ error: "Bad request." }, 400);
      const addr = req.headers.get("cf-connecting-ip") || "local";
      if (env.TURNSTILE_SECRET) {
        const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: String(body.token || ""), remoteip: addr });
        const r = await (await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form })).json();
        if (!r.success) return json({ error: "Verification failed. Try again." }, 403);
      }
      let id = /(?:^|; )v=([a-f0-9-]{36})/.exec(req.headers.get("cookie") || "")?.[1];
      id ||= crypto.randomUUID();
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(addr + today()));
      const cf = req.cf || {};
      const num = v => v == null || isNaN(v) ? null : Math.round(Number(v));
      const out = await arena.vote({
        day: body.day, pick: body.pick, id,
        ip: btoa(String.fromCharCode(...new Uint8Array(hash))),
        cc: /^[A-Z]{2}$/.test(cf.country) ? cf.country : "XX",
        lat: num(cf.latitude), lon: num(cf.longitude)
      });
      cache.at = 0;
      const res = json(out, out.error ? 409 : 200);
      res.headers.set("set-cookie", `v=${id}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`);
      return res;
    }
    if (req.method === "POST" && (url.pathname === "/api/ping" || url.pathname === "/api/react")) {
      if (req.headers.get("origin") !== url.origin) return json({ error: "Use the website." }, 403);
      const body = await req.json().catch(() => ({}));
      if (url.pathname === "/api/ping") return json({ online: await arena.ping(String(body?.id).slice(0, 40)) });
      if (!["🔥", "😱", "💪", "🙏", "😂"].includes(body?.e)) return json({ error: "Bad request." }, 400);
      const id = /(?:^|; )v=([a-f0-9-]{36})/.exec(req.headers.get("cookie") || "")?.[1] || "";
      const cc = /^[A-Z]{2}$/.test(req.cf?.country) ? req.cf.country : "XX";
      const out = await arena.react(id, body.e, cc);
      cache.at = 0;
      return json(out, out.error ? 429 : 200);
    }
    return new Response("Not found", { status: 404 });
  }
};
