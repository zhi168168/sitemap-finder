import http from "node:http";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { crawl, normalizeUrl } from "./crawler.mjs";
import { openStore, beijingDay, nextCheck } from "./store.mjs";
import { aiConfig, processKeywordQueue } from "./keywords.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dataDir = process.env.DATA_DIR || resolve(root, "data");
mkdirSync(dataDir, { recursive: true });
const store = openStore(resolve(dataDir, "radar.sqlite"));
const active = new Set(),
  retryAfter = new Map();
const enabled = () =>
  store.db.prepare("SELECT value FROM settings WHERE key='schedule'").get()
    ?.value !== "off";
async function check(id, kind = "manual") {
  const source = store.source(id);
  if (!source || active.has(id)) return;
  active.add(id);
  const runId = store.start(source, kind);
  try {
    const items = await crawl(source.url);
    const result = store.commit(source, items, runId, kind);
    try {
      await store.enqueueKeywords(source.id, items, result.baseline ? 0 : 10);
    } catch {}
    retryAfter.delete(id);
  } catch (e) {
    store.fail(source, runId, e.message);
    retryAfter.set(id, Date.now() + 15 * 60000);
  } finally {
    active.delete(id);
  }
}
function queue(ids, kind = "manual") {
  void (async () => {
    for (const id of ids) await check(id, kind);
  })().catch(console.error);
}
async function tick() {
  if (!enabled()) return;
  const now = new Date(),
    day = beijingDay(now);
  if (now < new Date(`${day}T08:00:00+08:00`)) return;
  // Claim the automatic run before network work; active covers concurrent manual checks.
  for (const source of store.sources()) {
    if (
      !source.enabled ||
      source.last_auto_day === day ||
      active.has(source.id) ||
      (retryAfter.get(source.id) || 0) > Date.now()
    )
      continue;
    await check(source.id, "auto");
  }
}
let ticking = false;
let analyzing = false;
const timer = setInterval(() => {
  if (!ticking) {
    ticking = true;
    tick().finally(() => (ticking = false));
  }
  if (!analyzing && aiConfig().key) {
    analyzing = true;
    processKeywordQueue(store)
      .catch(() => {})
      .finally(() => {
        analyzing = false;
      });
  }
}, 15000);
timer.unref();
const json = (res, code, value) => {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(value));
};
async function body(req) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 16384) throw new Error("请求过大");
  }
  return text ? JSON.parse(text) : {};
}
const password = process.env.ADMIN_PASSWORD;
const host = process.env.HOST || "127.0.0.1";
if (host !== "127.0.0.1" && host !== "localhost" && !password)
  throw new Error(
    "对外监听时请设置 ADMIN_PASSWORD，用于保护监测数据和管理操作",
  );
const server = http.createServer(async (req, res) => {
  try {
    if (password) {
      const given = Buffer.from(
        (req.headers.authorization || "").replace(/^Basic /, ""),
        "base64",
      ).toString();
      const expected = Buffer.from(`admin:${password}`),
        received = Buffer.from(given);
      if (
        received.length !== expected.length ||
        !timingSafeEqual(expected, received)
      ) {
        res.writeHead(401, {
          "WWW-Authenticate": 'Basic realm="Sitemap Radar", charset="UTF-8"',
        });
        res.end("请登录");
        return;
      }
    }
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      if (
        req.method !== "GET" &&
        req.headers.origin &&
        new URL(req.headers.origin).host !== req.headers.host
      ) {
        // Vite's development proxy preserves the original Host header.
        json(res, 403, { error: "不允许跨站操作" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/links")
        return json(res, 200, await store.history(url.searchParams));
      if (req.method === "GET" && url.pathname === "/api/ai/status")
        return json(res, 200, {
          ...(await store.keywordStatus()),
          configured: !!aiConfig().key,
          model: aiConfig().model,
        });
      if (req.method === "POST" && url.pathname === "/api/ai/settings") {
        await store.setAnalysisDays((await body(req)).days);
        return json(res, 200, {
          ...(await store.keywordStatus()),
          configured: !!aiConfig().key,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/ai/analyze") {
        if (!aiConfig().key)
          return json(res, 503, { error: "请配置 AI_API_KEY 后开始分析" });
        const input = await body(req);
        if (input.retryFailed) await store.retryKeywords();
        return json(res, 200, await processKeywordQueue(store));
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const day = url.searchParams.get("day") || beijingDay();
        const links = store.db
          .prepare(
            `SELECT links.*,sources.name AS source_name FROM links JOIN sources ON sources.id=links.source_id WHERE day=? AND baseline=0 ORDER BY first_seen DESC,url LIMIT 10000`,
          )
          .all(day);
        const stats = store.db
          .prepare(
            "SELECT count(*) AS links, count(DISTINCT CASE WHEN is_new_domain=1 THEN domain END) AS domains FROM links WHERE day=? AND baseline=0",
          )
          .get(day);
        return json(res, 200, {
          sources: store.sources(),
          links,
          stats,
          runs: store.db
            .prepare("SELECT * FROM runs ORDER BY started DESC LIMIT 100")
            .all(),
          active: [...active],
          today: beijingDay(),
          nextCheck: nextCheck(),
          scheduleEnabled: enabled(),
          day,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/sources") {
        const input = await body(req),
          address = normalizeUrl(String(input.url || "").trim());
        const name = String(input.name || new URL(address).hostname)
          .trim()
          .slice(0, 120);
        let id;
        try {
          id = store.add(name, address);
        } catch (e) {
          if (e.message.includes("UNIQUE"))
            return json(res, 409, { error: "该站点地图已经添加" });
          throw e;
        }
        queue([id]);
        return json(res, 201, { id });
      }
      const match = url.pathname.match(/^\/api\/sources\/([^/]+)$/);
      if (match && req.method === "PATCH") {
        if (!store.source(match[1]))
          return json(res, 404, { error: "站点地图不存在" });
        const input = await body(req);
        store.db
          .prepare("UPDATE sources SET enabled=? WHERE id=?")
          .run(input.enabled ? 1 : 0, match[1]);
        return json(res, 200, { ok: true });
      }
      if (match && req.method === "DELETE") {
        if (active.has(match[1]))
          return json(res, 409, { error: "正在检查，请稍后再删除" });
        store.db.prepare("DELETE FROM sources WHERE id=?").run(match[1]);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/check") {
        const input = await body(req);
        if (input.id && !store.source(input.id))
          return json(res, 404, { error: "站点地图不存在" });
        queue(
          input.id
            ? [input.id]
            : store
                .sources()
                .filter((s) => s.enabled)
                .map((s) => s.id),
        );
        return json(res, 202, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/schedule") {
        const input = await body(req);
        store.db
          .prepare(
            "INSERT INTO settings(key,value) VALUES('schedule',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(input.enabled ? "on" : "off");
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: "接口不存在" });
    }
    const dist = resolve(root, "dist"),
      relative = decodeURIComponent(url.pathname).replace(/^\//, "");
    let path = resolve(dist, relative || "index.html");
    if (
      path !== dist &&
      !path.startsWith(dist + "\\") &&
      !path.startsWith(dist + "/")
    )
      return json(res, 403, { error: "拒绝访问" });
    if (!extname(path)) path = resolve(dist, "index.html");
    if (!existsSync(path))
      return json(res, 404, { error: "页面尚未构建，请运行 pnpm build" });
    const types = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
    };
    res.writeHead(200, {
      "Content-Type": types[extname(path)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(readFileSync(path));
  } catch (e) {
    json(res, 400, { error: e.message || "操作失败" });
  }
});
server.listen(Number(process.env.PORT || 3080), host, () =>
  console.log(`站点雷达已启动：http://${host}:${process.env.PORT || 3080}`),
);
process.on("SIGTERM", () =>
  server.close(() => {
    clearInterval(timer);
    store.db.close();
    process.exit(0);
  }),
);
