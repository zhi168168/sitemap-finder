import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { openCloudStore } from "../server/cloud-store.mjs";
import { createCloudHandler } from "../server/cloud-handler.mjs";
import { sessionCookie, authenticated } from "../server/cloud-auth.mjs";
import { beijingDay } from "../server/time.mjs";
import { requestApi } from "../src/api.js";
import { checkHistory } from "./history-contract.mjs";
import { checkKeywordQueue } from "./keyword-contract.mjs";

test("Turso durable keyword queue and cached AI analysis", async (t) => {
  const { store } = await database(t);
  await checkKeywordQueue(store, async (id, items) =>
    store.complete(await store.claim(id, "manual"), items),
  );
});

test("Turso full history, pagination, date filters and updated lastmod", async (t) => {
  const { store } = await database(t);
  await checkHistory(store, async (id, items) =>
    store.complete(await store.claim(id, "manual"), items),
  );
});

const items = (...urls) => urls.map((url) => ({ url, lastmod: null }));
async function database(t) {
  const client = createClient({ url: "file::memory:" });
  t.after(() => client.close());
  return { client, store: await openCloudStore(client) };
}
test("cloud baseline and atomic delta survive independent store instances", async (t) => {
  const { client, store } = await database(t);
  const id = await store.add("Map", "https://example.com/map.xml");
  const first = await store.claim(id, "manual");
  assert.equal(await store.claim(id, "manual"), null);
  const other = await openCloudStore(client);
  assert.equal(await other.claim(id, "manual"), null);
  await assert.rejects(other.remove(id), /正在检查/);
  assert.deepEqual(
    await store.complete(first, items("https://example.com/a")),
    { baseline: true, added: 0, newDomains: 0, total: 1 },
  );
  const second = await other.claim(id, "auto");
  await other.complete(
    second,
    items("https://example.com/b", "https://new.org/a", "https://new.org/b"),
  );
  const state = await store.state();
  assert.equal(Number(state.stats.links), 3);
  assert.equal(Number(state.stats.domains), 1);
  assert.equal(state.links.filter((x) => x.is_new_domain).length, 1);
  assert.equal(await store.claim(id, "auto"), null);
  assert.equal((await store.source(id)).last_auto_day, beijingDay());
  const third = await store.claim(id, "manual");
  await store.fail(third, "网络错误");
  assert.equal((await store.state()).links.length, 3);
  assert.equal((await store.source(id)).last_error, "网络错误");
  const fourth = await store.claim(id, "manual");
  await store.complete(fourth, items("https://example.com/a"));
  assert.equal((await store.state()).links.length, 3);
  const id2 = await store.add("Second", "https://second.com/map.xml");
  await store.complete(
    await store.claim(id2, "manual"),
    items("https://new.org/c"),
  );
  assert.equal(Number((await store.state()).stats.domains), 1);
  await store.remove(id2);
  assert.equal(await store.source(id2), undefined);
});
test("expired cloud leases recover but live leases survive cold starts", async (t) => {
  const { client, store } = await database(t),
    id = await store.add("Map", "https://example.com/map.xml");
  const job = await store.claim(id, "manual");
  assert.equal((await (await openCloudStore(client)).state()).active.length, 1);
  await client.execute({
    sql: "UPDATE sources SET lease_until=0 WHERE id=?",
    args: [id],
  });
  const state = await store.state();
  assert.equal(state.active.length, 0);
  assert.equal(state.runs[0].status, "error");
  await assert.rejects(
    store.complete(job, items("https://example.com/a")),
    /过期/,
  );
  assert.equal((await store.source(id)).initialized, 0);
});
test("cloud staging failure rolls back links, global domains and baseline", async (t) => {
  const { client, store } = await database(t),
    id = await store.add("Map", "https://example.com/map.xml");
  const job = await store.claim(id, "manual");
  await client.execute(
    "CREATE TRIGGER fail_insert BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
  );
  await assert.rejects(store.complete(job, items("https://example.com/a")));
  assert.equal((await store.source(id)).initialized, 0);
  assert.equal(
    Number(
      (await client.execute("SELECT count(*) AS n FROM domains")).rows[0].n,
    ),
    0,
  );
  await store.fail(job, "写入失败");
  assert.equal(
    Number(
      (await client.execute("SELECT count(*) AS n FROM staging")).rows[0].n,
    ),
    0,
  );
});
test("signed sessions reject forged, expired and rotated credentials", () => {
  const cookie = sessionCookie("secret").split(";")[0];
  assert.equal(authenticated({ headers: { cookie } }, "secret"), true);
  assert.equal(authenticated({ headers: { cookie } }, "rotated"), false);
  assert.equal(
    authenticated({ headers: { cookie: "radar_session=1.forged" } }, "secret"),
    false,
  );
});
function request(handler, route, { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      url: "/api/router?route=" + route,
      method,
      body,
      headers: { host: "radar.example", ...headers },
    };
    const response = {
      headers: {},
      setHeader(k, v) {
        this.headers[k.toLowerCase()] = v;
      },
      end(text) {
        resolve({
          status: this.statusCode,
          headers: this.headers,
          body: JSON.parse(text),
        });
      },
    };
    Promise.resolve(handler(req, response)).catch(reject);
  });
}
test("Vercel routing, missing setup, auth, durable checks and secured cron", async (t) => {
  const { store } = await database(t),
    tasks = [];
  const env = {
    TURSO_DATABASE_URL: "libsql://example.test",
    TURSO_AUTH_TOKEN: "test-token",
    ADMIN_PASSWORD: "test-password",
    CRON_SECRET: "test-cron",
    VERCEL: "0",
  };
  let calls = 0;
  const handler = createCloudHandler({
    getStore: async () => store,
    defer: (task) => tasks.push(task),
    env,
    crawlMap: async () => {
      calls++;
      return items("https://example.com/a");
    },
  });
  const noConfig = createCloudHandler({
    getStore: () => {
      throw Error("must not initialize");
    },
    defer: () => {},
    env: {},
  });
  const setup = await request(noConfig, "state");
  assert.equal(setup.status, 200);
  assert.equal(setup.body.setupRequired, true);
  assert.equal(setup.body.missingConfig.length, 3);
  assert.equal((await request(handler, "state")).body.needsLogin, true);
  assert.equal(
    (
      await request(handler, "sources", {
        method: "POST",
        body: { url: "https://example.com/map.xml" },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request(handler, "login", {
        method: "POST",
        body: { password: "wrong" },
      })
    ).status,
    401,
  );
  const login = await request(handler, "login", {
    method: "POST",
    body: { password: "test-password" },
  });
  const cookie = login.headers["set-cookie"].split(";")[0];
  const auth = { cookie };
  assert.equal((await request(handler, "ai/status")).status, 401);
  assert.equal(
    (await request(handler, "ai/worker", { method: "POST" })).status,
    401,
  );
  assert.equal(
    (await request(handler, "ai/status", { headers: auth })).body.configured,
    false,
  );
  assert.equal(
    (
      await request(handler, "ai/analyze", {
        method: "POST",
        headers: auth,
        body: {},
      })
    ).status,
    503,
  );
  assert.equal((await request(handler, "links")).status, 401);
  assert.equal(
    (await request(handler, "links", { headers: auth })).body.total,
    0,
  );
  assert.equal(
    (await request(handler, "links&day=2026-02-30", { headers: auth })).status,
    400,
  );
  assert.equal(
    (
      await request(handler, "sources", {
        method: "POST",
        headers: { ...auth, origin: "https://evil.example" },
        body: {},
      })
    ).status,
    403,
  );
  const added = await request(handler, "sources", {
    method: "POST",
    headers: auth,
    body: { url: "https://example.com/map.xml" },
  });
  assert.equal(added.status, 201);
  await Promise.all(tasks);
  const history = await request(handler, "links", { headers: auth });
  assert.equal(history.body.total, 1);
  assert.equal(history.body.links[0].baseline, 1);
  assert.equal(
    (await request(handler, "state", { headers: auth })).body.sources[0].total,
    1,
  );
  assert.equal((await request(handler, "cron")).status, 401);
  const cron = await request(handler, "cron", {
    headers: { authorization: "Bearer test-cron" },
  });
  assert.equal(cron.status, 200);
  assert.equal(cron.body.checked, 1);
  assert.equal(
    (
      await request(handler, "cron", {
        headers: { authorization: "Bearer test-cron" },
      })
    ).body.checked,
    0,
  );
  assert.equal(calls, 2);
  await request(handler, "schedule", {
    method: "POST",
    headers: auth,
    body: { enabled: false },
  });
  assert.equal(
    (
      await request(handler, "cron", {
        headers: { authorization: "Bearer test-cron" },
      })
    ).body.paused,
    true,
  );
  const failed = createCloudHandler({
    getStore: async () => {
      throw Error("token=private");
    },
    defer: () => {},
    env,
  });
  const failure = await request(failed, "state", { headers: auth });
  assert.equal(failure.status, 503);
  assert.equal(JSON.stringify(failure).includes("private"), false);
});
test("sitemap checks automatically analyze new keywords and protect background workers", async (t) => {
  const { store } = await database(t),
    tasks = [];
  const env = {
    TURSO_DATABASE_URL: "libsql://test",
    TURSO_AUTH_TOKEN: "token",
    ADMIN_PASSWORD: "password",
    CRON_SECRET: "cron",
    AI_API_KEY: "test-key",
    VERCEL: "0",
  };
  let checks = 0,
    calls = 0;
  const handler = createCloudHandler({
    getStore: async () => store,
    defer: (task) => tasks.push(task),
    env,
    crawlMap: async () => {
      checks++;
      return items(
        "https://example.com/pdf-editor",
        ...(checks > 1 ? ["https://example.com/image-converter"] : []),
      );
    },
    aiFetcher: async (_url, options) => {
      calls++;
      const keywords = JSON.parse(JSON.parse(options.body).input).keywords;
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            results: keywords.map((keyword) => ({
              keyword,
              verdict: "谨慎",
              intent: "完成在线任务",
              reason: "需要验证付费需求",
              product: "工具产品",
              risks: "同质化",
            })),
          }),
        }),
      );
    },
  });
  const auth = { cookie: sessionCookie("password").split(";")[0] };
  const source = await request(handler, "sources", {
    method: "POST",
    headers: auth,
    body: { url: "https://example.com/sitemap.xml" },
  });
  await Promise.all(tasks.splice(0));
  assert.equal((await store.keywordStatus()).done, 1);
  await request(handler, "check", {
    method: "POST",
    headers: auth,
    body: { id: source.body.id },
  });
  await Promise.all(tasks.splice(0));
  assert.equal((await store.keywordStatus()).done, 2);
  assert.equal(calls, 2);
  const worker = await request(handler, "ai/worker", {
    method: "POST",
    headers: { authorization: "Bearer cron" },
  });
  assert.equal(worker.status, 202);
  await Promise.all(tasks.splice(0));
  assert.equal(calls, 2);
});

test("Vercel analysis continuation schedules only an authenticated worker", async () => {
  let target, credential;
  const store = {
    acquireAnalysisWorker: async () => "test-lease",
    releaseAnalysisWorker: async () => {},
    seedKeywords: async () => 0,
    claimKeywords: async () => [],
    keywordStatus: async () => ({
      pending: 1,
      running: 0,
      error: 0,
      done: 0,
      unqueued: 0,
      ready: 1,
    }),
  };
  const handler = createCloudHandler({
    getStore: async () => store,
    defer: () => {},
    env: {
      DATABASE_URL: "postgresql://test",
      ADMIN_PASSWORD: "password",
      CRON_SECRET: "cron",
      AI_API_KEY: "key",
      VERCEL_PROJECT_PRODUCTION_URL: "project.vercel.app",
    },
    continuationFetcher: async (url, options) => {
      target = url;
      credential = options.headers.authorization;
      return new Response("{}", { status: 202 });
    },
  });
  const response = await request(handler, "ai/analyze", {
    method: "POST",
    headers: { cookie: sessionCookie("password").split(";")[0] },
    body: {},
  });
  assert.equal(response.body.backgroundScheduled, true);
  assert.equal(target, "https://project.vercel.app/api/ai/worker");
  assert.equal(credential, "Bearer cron");
  assert.equal(JSON.stringify(response.body).includes("Bearer"), false);
});

test("continuation retries alternate deployment hosts and records failures instead of silently stopping", async () => {
  for (const statuses of [
    [503, 202],
    [403, 403, 403],
  ]) {
    const seen = [],
      health = [];
    const store = {
      acquireAnalysisWorker: async () => "lease",
      releaseAnalysisWorker: async () => {},
      seedKeywords: async () => 0,
      claimKeywords: async () => [],
      keywordStatus: async () => ({ ready: 1, pending: 1, unqueued: 0 }),
      recordAnalysisDispatch: async (error) => health.push(error || null),
    };
    const handler = createCloudHandler({
      getStore: async () => store,
      defer: () => {},
      env: {
        DATABASE_URL: "postgresql://test",
        ADMIN_PASSWORD: "password",
        CRON_SECRET: "cron",
        AI_API_KEY: "test",
        VERCEL_PROJECT_PRODUCTION_URL: "production.vercel.app",
        VERCEL_URL: "deployment.vercel.app",
      },
      continuationFetcher: async (url) => {
        seen.push(url);
        return new Response("{}", { status: statuses[seen.length - 1] });
      },
    });
    const result = await request(handler, "ai/analyze", {
      method: "POST",
      headers: { cookie: sessionCookie("password").split(";")[0] },
      body: {},
    });
    assert.equal(seen.length, statuses.length);
    assert.equal(seen[1], "https://deployment.vercel.app/api/ai/worker");
    assert.equal(result.body.backgroundScheduled, statuses.at(-1) === 202);
    assert.equal(health.length, 1);
    if (statuses.at(-1) === 403) assert.match(health[0], /HTTP 403/);
    else assert.equal(health[0], null);
  }
});

test("status polling restarts an idle backlog and leaves active work alone", async (t) => {
  const { store } = await database(t);
  const id = await store.add("Backlog", "https://example.com/sitemap.xml");
  await store.complete(
    await store.claim(id, "manual"),
    items("https://example.com/december-first-tool"),
  );
  await store.seedKeywords();
  await store.recordAnalysisDispatch(
    "后台续跑请求失败（HTTP 403），队列已保存",
  );
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const tasks = [];
  const handler = createCloudHandler({
    getStore: async () => store,
    defer: (task) => tasks.push(task),
    env: {
      DATABASE_URL: "postgresql://test",
      ADMIN_PASSWORD: "password",
      CRON_SECRET: "cron",
      AI_API_KEY: "test",
    },
    aiFetcher: async () => {
      await gate;
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            results: [
              {
                keyword: "december first tool",
                verdict: "谨慎",
                intent: "完成任务",
                reason: "验证需求",
                product: "在线工具",
                risks: "竞争",
              },
            ],
          }),
        }),
      );
    },
  });
  const auth = { cookie: sessionCookie("password").split(";")[0] };
  const first = await request(handler, "ai/status", { headers: auth });
  assert.equal(first.body.recovering, true);
  assert.match(first.body.dispatchError, /HTTP 403/);
  await new Promise((resolve) => setImmediate(resolve));
  const second = await request(handler, "ai/status", { headers: auth });
  assert.equal(second.body.recovering, false);
  assert.equal(tasks.length, 1);
  finish();
  await Promise.all(tasks);
  assert.equal((await store.keywordStatus()).done, 1);
  await store.deferAnalysisRetry();
  await store.complete(
    await store.claim(id, "manual"),
    items("https://example.com/another-tool"),
  );
  await store.seedKeywords();
  const noWork = await request(handler, "ai/status", { headers: auth });
  assert.equal(noWork.body.recovering, false);
  assert.equal(noWork.body.pending, 1);
});

test("frontend explains non-JSON Vercel errors and preserves backend errors", async (t) => {
  const original = global.fetch;
  t.after(() => (global.fetch = original));
  global.fetch = async () =>
    new Response("The page could not be found", { status: 404 });
  await assert.rejects(requestApi("state"), /后端接口未部署/);
  global.fetch = async () =>
    new Response("<html>Function crashed</html>", { status: 500 });
  await assert.rejects(requestApi("state"), /HTTP 500/);
  global.fetch = async () =>
    new Response(JSON.stringify({ error: "数据库尚未配置" }), { status: 503 });
  await assert.rejects(requestApi("state"), /数据库尚未配置/);
});
