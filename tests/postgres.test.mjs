import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { openPostgresStore } from "../server/postgres-store.mjs";
import { cloudConfig, postgresUrl } from "../server/cloud-config.mjs";
import { checkHistory } from "./history-contract.mjs";
import { checkKeywordQueue } from "./keyword-contract.mjs";

test("PostgreSQL durable keyword queue and cached AI analysis", async (t) => {
  const { store } = await database(t);
  await checkKeywordQueue(store, async (id, items) =>
    store.complete(await store.claim(id, "manual"), items),
  );
});

test("PostgreSQL full history, pagination, date filters and updated lastmod", async (t) => {
  const { store } = await database(t);
  await checkHistory(store, async (id, items) =>
    store.complete(await store.claim(id, "manual"), items),
  );
});

// PGlite executes real PostgreSQL SQL in memory. Serialize pool clients because
// the embedded engine has one session, while production pg uses separate ones.
async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  let tail = Promise.resolve();
  const pool = {
    async connect() {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      return {
        query: (sql, args = []) =>
          args.length
            ? db.query(sql, args)
            : db.exec(sql).then((results) => results.at(-1)),
        release,
      };
    },
    async query(sql, args) {
      const client = await pool.connect();
      try {
        return await client.query(sql, args);
      } finally {
        client.release();
      }
    },
  };
  return { pool, store: await openPostgresStore(pool) };
}
const items = (...urls) => urls.map((url) => ({ url, lastmod: null }));

test("Neon configuration accepts Vercel integration names and prefers PostgreSQL", () => {
  for (const key of [
    "DATABASE_URL",
    "POSTGRES_URL",
    "STORAGE_DATABASE_URL",
    "STORAGE_URL",
    "NEON_DATABASE_URL",
  ]) {
    const env = {
      [key]: "postgresql://test",
      ADMIN_PASSWORD: "password",
      CRON_SECRET: "cron",
    };
    assert.equal(postgresUrl(env), "postgresql://test");
    assert.deepEqual(cloudConfig(env), { provider: "neon", missing: [] });
  }
  assert.deepEqual(cloudConfig({}), {
    provider: "neon",
    missing: ["DATABASE_URL", "ADMIN_PASSWORD", "CRON_SECRET"],
  });
  assert.equal(
    cloudConfig({
      DATABASE_URL: "postgresql://test",
      TURSO_DATABASE_URL: "libsql://test",
    }).provider,
    "neon",
  );
  assert.equal(
    cloudConfig({ TURSO_DATABASE_URL: "libsql://test" }).provider,
    "turso",
  );
});

test("PostgreSQL baseline, deltas, global domain deduplication and persisted settings", async (t) => {
  const { pool, store } = await database(t);
  await pool.query(
    "CREATE TABLE unrelated_data (value text); INSERT INTO unrelated_data VALUES ('keep')",
  );
  const id = await store.add("Map", "https://example.com/map.xml");
  await assert.rejects(
    store.add("Duplicate", "https://example.com/map.xml"),
    (e) => e.code === "23505",
  );
  const job = await store.claim(id, "manual");
  assert.equal(await store.claim(id, "manual"), null);
  await assert.rejects(store.remove(id), /正在检查/);
  assert.deepEqual(await store.complete(job, items("https://example.com/a")), {
    baseline: true,
    added: 0,
    newDomains: 0,
    total: 1,
  });
  const other = await openPostgresStore(pool);
  assert.deepEqual(
    await other.complete(
      await other.claim(id, "auto"),
      items(
        "https://example.com/a",
        "https://example.com/b",
        "https://new.org/a",
        "https://new.org/b",
        "https://new.org/b",
      ),
    ),
    { baseline: false, added: 3, newDomains: 1, total: 4 },
  );
  assert.equal(await store.claim(id, "auto"), null);
  const second = await store.add("Second", "https://second.com/map.xml");
  await store.complete(
    await store.claim(second, "manual"),
    items("https://second.com/a"),
  );
  await store.complete(
    await store.claim(second, "manual"),
    items("https://new.org/c"),
  );
  const state = await other.state();
  assert.deepEqual(state.stats, { links: 4, domains: 1 });
  assert.equal(state.databaseProvider, "neon");
  assert.equal(state.sources.find((s) => s.id === id).total, 4);
  assert.equal(state.links.filter((l) => l.is_new_domain).length, 1);
  assert.equal("lock_id" in state.sources[0], false);
  await store.setEnabled(false);
  assert.equal(await other.enabled(), false);
  await store.toggle(id, false);
  assert.equal((await other.source(id)).enabled, 0);
  await store.remove(second);
  assert.equal(await store.source(second), undefined);
  assert.equal(
    (await pool.query("SELECT value FROM unrelated_data")).rows[0].value,
    "keep",
  );
});

test("PostgreSQL failure rolls back complete transaction and expired jobs cannot overwrite a new lease", async (t) => {
  const { pool, store } = await database(t);
  const id = await store.add("Map", "https://example.com/map.xml");
  const job = await store.claim(id, "manual");
  await pool.query(
    "ALTER TABLE radar_runs ADD CONSTRAINT injected_failure CHECK (status <> 'baseline')",
  );
  await assert.rejects(store.complete(job, items("https://example.com/a")));
  assert.equal((await store.source(id)).initialized, 0);
  assert.equal(
    (await pool.query("SELECT count(*)::integer AS n FROM radar_domains"))
      .rows[0].n,
    0,
  );
  assert.equal(
    (await pool.query("SELECT count(*)::integer AS n FROM radar_links")).rows[0]
      .n,
    0,
  );
  await pool.query("ALTER TABLE radar_runs DROP CONSTRAINT injected_failure");
  await pool.query("UPDATE radar_sources SET lease_until=0 WHERE id=$1", [id]);
  assert.equal((await store.state()).runs[0].status, "error");
  const replacement = await store.claim(id, "manual");
  await assert.rejects(
    store.complete(job, items("https://stale.org/a")),
    /过期/,
  );
  await store.fail(job, "late failure");
  assert.equal((await store.source(id)).lock_id, replacement.runId);
  await store.complete(replacement, items("https://example.com/a"));
  const retry = await store.claim(id, "auto");
  await store.fail(retry, "网络错误");
  assert.equal((await store.source(id)).last_auto_day, null);
  assert.equal((await store.source(id)).last_error, "网络错误");
  assert.equal((await store.state()).stats.links, 0);
});
