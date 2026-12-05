import { normalizeUrl, crawl } from "./crawler.mjs";
import { beijingDay, nextCheck } from "./time.mjs";
import { equalSecret, sessionCookie, authenticated } from "./cloud-auth.mjs";
import { cloudConfig } from "./cloud-config.mjs";
import {
  aiConfig,
  processKeywordQueue,
  AI_QUEUE_BUDGET_MS,
} from "./keywords.mjs";
const emptyState = () => ({
  sources: [],
  links: [],
  runs: [],
  stats: { links: 0, domains: 0 },
  active: [],
  today: beijingDay(),
  nextCheck: nextCheck(),
  scheduleEnabled: false,
  runtime: "vercel",
});
const send = (res, code, value) => {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify(value));
};
async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    if (req.body.length > 16384) throw new Error("请求过大");
    return JSON.parse(req.body);
  }
  let text = "";
  for await (const part of req) {
    text += part;
    if (text.length > 16384) throw new Error("请求过大");
  }
  return text ? JSON.parse(text) : {};
}
export function createCloudHandler({
  getStore,
  defer,
  env = process.env,
  crawlMap = crawl,
  aiFetcher,
  continuationFetcher = fetch,
}) {
  async function continueAnalysis(store, result) {
    const hosts = [
      ...new Set(
        [env.VERCEL_PROJECT_PRODUCTION_URL, env.VERCEL_URL].filter(
          (host) => host && /^[a-zA-Z0-9.-]+$/.test(host),
        ),
      ),
    ];
    if (
      !result.configured ||
      result.blocked ||
      result.workerBusy ||
      !(result.ready || result.unqueued)
    )
      return false;
    if (!hosts.length || !env.CRON_SECRET) {
      await store.recordAnalysisDispatch?.(
        "后台续跑未配置完整，请检查 Vercel 域名与 CRON_SECRET",
      );
      return false;
    }
    let error = "后台续跑连接失败，队列已保存";
    // At most 15 seconds, inside the function's reserved continuation budget.
    for (let attempt = 0; attempt < 3; attempt++) {
      const host = hosts[attempt % hosts.length];
      try {
        const response = await continuationFetcher(
          `https://${host}/api/ai/worker`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${env.CRON_SECRET}`,
              ...(env.VERCEL_AUTOMATION_BYPASS_SECRET
                ? {
                    "x-vercel-protection-bypass":
                      env.VERCEL_AUTOMATION_BYPASS_SECRET,
                  }
                : {}),
            },
            redirect: "error",
            signal: AbortSignal.timeout(5000),
          },
        );
        await response.body?.cancel();
        if (response.ok) {
          await store.recordAnalysisDispatch?.();
          return true;
        }
        error = `后台续跑请求失败（HTTP ${response.status}），队列已保存`;
      } catch {
        error = "后台续跑连接失败或超时，队列已保存";
      }
    }
    await store.recordAnalysisDispatch?.(error);
    return false;
  }
  async function analyzeAndContinue(store, budgetMs = AI_QUEUE_BUDGET_MS) {
    const result = await processKeywordQueue(store, {
      env,
      budgetMs,
      fetcher: aiFetcher,
    });
    if (!result.blocked && !(result.ready || result.unqueued))
      await store.recordAnalysisDispatch?.();
    return {
      ...result,
      backgroundScheduled: await continueAnalysis(store, result),
    };
  }
  async function backgroundAnalysis(store, started) {
    try {
      await analyzeAndContinue(
        store,
        Math.max(0, 280000 - (Date.now() - started)),
      );
    } catch {
      await store.recordAnalysisDispatch?.(
        "后台分析任务中断，待处理队列已保存，可自动恢复",
      );
    }
  }
  async function run(store, job) {
    let items;
    try {
      items = await crawlMap(job.source.url, undefined, {
        timeoutMs: 210000,
        maxUrls: 20000,
      });
    } catch (e) {
      await store.fail(
        job,
        e.name === "TimeoutError" || e.name === "AbortError"
          ? "检查超时，请分开添加子地图"
          : e.message,
      );
      return;
    }
    try {
      const result = await store.complete(job, items);
      // A separate durable queue keeps AI outages from undoing a sitemap crawl.
      try {
        await store.enqueueKeywords(
          job.source.id,
          items,
          result.baseline ? 0 : 10,
        );
      } catch {}
    } catch {
      await store.fail(job, "数据库写入失败，本次未更新基线，请重试");
    }
  }
  async function analyzePending(store, started) {
    const budgetMs = Math.min(
      AI_QUEUE_BUDGET_MS,
      280000 - (Date.now() - started),
    );
    if (budgetMs < 5000) return;
    try {
      await analyzeAndContinue(store, budgetMs);
    } catch {}
  }
  async function dispatch(store, ids, kind) {
    const jobs = [];
    for (const id of ids) {
      const job = await store.claim(id, kind);
      if (job) jobs.push(job);
    }
    return jobs;
  }
  return async function handler(req, res) {
    const started = Date.now();
    const parsed = new URL(req.url, "http://localhost"),
      route = String(
        req.query?.route ||
          parsed.searchParams.get("route") ||
          parsed.pathname.replace(/^\/api\//, ""),
      );
    const { missing, provider } = cloudConfig(env);
    const cron = route === "cron" || route === "ai/worker";
    if (
      cron &&
      (!env.CRON_SECRET ||
        !equalSecret(req.headers.authorization, `Bearer ${env.CRON_SECRET}`))
    )
      return send(res, 401, { error: "定时任务未授权" });
    if (missing.length) {
      if (req.method === "GET" && route === "state")
        return send(res, 200, {
          ...emptyState(),
          setupRequired: true,
          databaseProvider: provider,
          missingConfig: missing,
        });
      return send(res, 503, {
        error: `Vercel 尚未配置：${missing.join("、")}`,
      });
    }
    if (req.method !== "GET" && req.headers.origin) {
      try {
        if (new URL(req.headers.origin).host !== req.headers.host)
          return send(res, 403, { error: "不允许跨站操作" });
      } catch {
        return send(res, 403, { error: "来源无效" });
      }
    }
    if (req.method === "POST" && route === "login") {
      try {
        const input = await readBody(req);
        if (!equalSecret(input.password, env.ADMIN_PASSWORD))
          return send(res, 401, { error: "管理密码不正确" });
        res.setHeader(
          "Set-Cookie",
          sessionCookie(env.ADMIN_PASSWORD, env.VERCEL !== "0"),
        );
        return send(res, 200, { ok: true });
      } catch {
        return send(res, 400, { error: "登录请求格式无效" });
      }
    }
    if (!cron && !authenticated(req, env.ADMIN_PASSWORD)) {
      if (req.method === "GET" && route === "state")
        return send(res, 200, { ...emptyState(), needsLogin: true });
      return send(res, 401, { error: "请先输入管理密码登录" });
    }
    let store;
    try {
      store = await getStore();
    } catch {
      return send(res, 503, {
        error:
          provider === "neon"
            ? "Neon 数据库连接失败，请检查 Vercel 项目的数据库连接和 DATABASE_URL（或 STORAGE_URL）"
            : "云数据库连接失败，请检查 Vercel 中的 TURSO_DATABASE_URL 与 TURSO_AUTH_TOKEN",
      });
    }
    try {
      if (req.method === "POST" && route === "ai/worker") {
        if (!aiConfig(env).key)
          return send(res, 503, { error: "尚未配置 AI_API_KEY" });
        defer(backgroundAnalysis(store, started));
        return send(res, 202, { ok: true });
      }
      if (req.method === "GET" && route === "ai/status") {
        const config = aiConfig(env);
        const status = await store.keywordStatus();
        const recovering =
          !!config.key &&
          (status.ready > 0 || status.unqueued > 0) &&
          !status.activeWorkers &&
          !(status.retryAfter > Date.now());
        if (recovering) defer(backgroundAnalysis(store, started));
        return send(res, 200, {
          ...status,
          recovering,
          configured: !!config.key,
          model: config.model,
        });
      }
      if (req.method === "POST" && route === "ai/settings") {
        await store.setAnalysisDays((await readBody(req)).days);
        return send(res, 200, {
          ...(await store.keywordStatus()),
          configured: !!aiConfig(env).key,
        });
      }
      if (req.method === "POST" && route === "ai/analyze") {
        if (!aiConfig(env).key)
          return send(res, 503, {
            error: "请在 Vercel 配置 AI_API_KEY 并重新部署后开始分析",
          });
        const input = await readBody(req);
        if (input.retryFailed) await store.retryKeywords();
        return send(
          res,
          200,
          await analyzeAndContinue(
            store,
            Math.max(0, 280000 - (Date.now() - started)),
          ),
        );
      }
      if (req.method === "GET" && route === "links")
        return send(res, 200, await store.history(parsed.searchParams));
      if (req.method === "GET" && route === "state") {
        const day = parsed.searchParams.get("day") || beijingDay();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
          return send(res, 400, { error: "日期格式应为 YYYY-MM-DD" });
        return send(res, 200, await store.state(day));
      }
      if (req.method === "GET" && route === "cron") {
        await store.recover();
        if (!(await store.enabled()))
          return send(res, 200, { ok: true, paused: true });
        const sources = (await store.sources()).filter(
          (s) => s.enabled && s.last_auto_day !== beijingDay(),
        );
        // Bound concurrency and duration: all jobs share the function's lifetime.
        // A larger collection should use a long-running server rather than one cron invocation.
        const jobs = await dispatch(
          store,
          sources.map((s) => s.id),
          "auto",
        );
        await Promise.all(jobs.map((job) => run(store, job)));
        await analyzePending(store, started);
        return send(res, 200, { ok: true, checked: jobs.length });
      }
      if (req.method === "POST" && route === "sources") {
        const input = await readBody(req),
          url = normalizeUrl(String(input.url || "").trim()),
          name = String(input.name || new URL(url).hostname)
            .trim()
            .slice(0, 120);
        let id;
        try {
          id = await store.add(name, url);
        } catch (e) {
          if (
            e.code === "SQLITE_CONSTRAINT_UNIQUE" ||
            e.code === "23505" ||
            e.message?.includes("UNIQUE")
          )
            return send(res, 409, { error: "该站点地图已经添加" });
          if (e.message?.startsWith("Vercel 版最多"))
            return send(res, 400, { error: e.message });
          throw e;
        }
        const jobs = await dispatch(store, [id], "manual");
        defer(
          Promise.all(jobs.map((job) => run(store, job))).then(() =>
            analyzePending(store, started),
          ),
        );
        return send(res, 201, { id });
      }
      const match = route.match(/^sources\/([^/]+)$/);
      if (match && ["PATCH", "DELETE"].includes(req.method)) {
        if (!(await store.source(match[1])))
          return send(res, 404, { error: "站点地图不存在" });
        if (req.method === "PATCH")
          await store.toggle(match[1], !!(await readBody(req)).enabled);
        else {
          try {
            await store.remove(match[1]);
          } catch (e) {
            if (e.message === "正在检查，请稍后再删除")
              return send(res, 409, { error: e.message });
            throw e;
          }
        }
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && route === "check") {
        const input = await readBody(req);
        if (input.id && !(await store.source(input.id)))
          return send(res, 404, { error: "站点地图不存在" });
        await store.recover();
        const ids = input.id
          ? [input.id]
          : (await store.sources()).filter((s) => s.enabled).map((s) => s.id);
        const jobs = await dispatch(store, ids, "manual");
        defer(
          Promise.all(jobs.map((job) => run(store, job))).then(() =>
            analyzePending(store, started),
          ),
        );
        return send(res, 202, { ok: true, started: jobs.length });
      }
      if (req.method === "POST" && route === "schedule") {
        await store.setEnabled(!!(await readBody(req)).enabled);
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && route === "logout") {
        res.setHeader(
          "Set-Cookie",
          "radar_session=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0; Secure",
        );
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "接口不存在" });
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof TypeError)
        return send(res, 400, { error: "请求参数无效，请检查输入格式" });
      return send(res, 503, {
        error: "云数据库操作失败，请检查数据库连接并重试",
      });
    }
  };
}
