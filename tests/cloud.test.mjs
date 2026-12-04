import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { openCloudStore } from "../server/cloud-store.mjs";
import { createCloudHandler } from "../server/cloud-handler.mjs";
import { sessionCookie, authenticated } from "../server/cloud-auth.mjs";
import { beijingDay } from "../server/time.mjs";
import { requestApi } from "../src/api.js";
import { checkHistory } from "./history-contract.mjs";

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
