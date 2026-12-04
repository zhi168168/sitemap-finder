import { randomUUID } from "node:crypto";
import { domainOf } from "./crawler.mjs";
import { beijingDay, nextCheck } from "./time.mjs";
import { historyQuery, historyResult } from "./link-history.mjs";
import { keywordSchema, installKeywordStore } from "./keyword-store.mjs";

// Only radar_* tables belong to this application. Other Neon data is untouched.
export async function openPostgresStore(pool) {
  const transaction = async (fn) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await fn(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  const globalLock = (client) =>
    client.query("SELECT pg_advisory_xact_lock(746362001)");
  // Cold starts may initialize concurrently. Serialize DDL to avoid catalog races.
  await transaction(async (client) => {
    await globalLock(client);
    await client.query(keywordSchema("radar_"));
    await client.query(`
      CREATE TABLE IF NOT EXISTS radar_sources(id TEXT PRIMARY KEY,created_seq BIGSERIAL,name TEXT NOT NULL,url TEXT NOT NULL UNIQUE,enabled INTEGER NOT NULL DEFAULT 1,initialized INTEGER NOT NULL DEFAULT 0,last_checked TEXT,last_error TEXT,last_auto_day TEXT,lock_id TEXT,lease_until BIGINT NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS radar_links(source_id TEXT NOT NULL,url TEXT NOT NULL,domain TEXT NOT NULL,lastmod TEXT,first_seen TEXT NOT NULL,day TEXT NOT NULL,baseline INTEGER NOT NULL,is_new_domain INTEGER NOT NULL,PRIMARY KEY(source_id,url));
      CREATE INDEX IF NOT EXISTS radar_links_day ON radar_links(day,baseline);
      CREATE TABLE IF NOT EXISTS radar_domains(domain TEXT PRIMARY KEY,first_seen TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS radar_runs(id TEXT PRIMARY KEY,source_id TEXT,source_name TEXT NOT NULL,started TEXT NOT NULL,finished TEXT,status TEXT NOT NULL,added INTEGER NOT NULL DEFAULT 0,new_domains INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,error TEXT,kind TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS radar_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    `);
  });
  const query = (sql, args = []) => pool.query(sql, args);
  const one = async (sql, args = []) => (await query(sql, args)).rows[0];
  const store = {
    async history(params) {
      const q = historyQuery(params, true);
      return store.enrichKeywords(
        await transaction(async (client) => {
          await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          const count = await client.query(q.count.sql, q.count.args);
          const list = await client.query(q.list.sql, q.list.args);
          return historyResult(q, count.rows[0].total, list.rows);
        }),
      );
    },
    async sources() {
      return (
        await query(
          "SELECT s.*, (SELECT count(*)::integer FROM radar_links WHERE source_id=s.id) AS total FROM radar_sources s ORDER BY created_seq DESC",
        )
      ).rows;
    },
    source: (id) => one("SELECT * FROM radar_sources WHERE id=$1", [id]),
    async enabled() {
      return (
        (await one("SELECT value FROM radar_settings WHERE key='schedule'"))
          ?.value !== "off"
      );
    },
    async setEnabled(enabled) {
      await query(
        "INSERT INTO radar_settings(key,value) VALUES('schedule',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [enabled ? "on" : "off"],
      );
    },
    async add(name, url) {
      return transaction(async (client) => {
        await globalLock(client);
        const count = (
          await client.query("SELECT count(*)::integer AS n FROM radar_sources")
        ).rows[0].n;
        if (count >= 10)
          throw new Error(
            "Vercel 版最多添加 10 个来源；更多来源请使用常驻服务器版",
          );
        const id = randomUUID();
        await client.query(
          "INSERT INTO radar_sources(id,name,url) VALUES($1,$2,$3)",
          [id, name, url],
        );
        return id;
      });
    },
    async toggle(id, enabled) {
      await query("UPDATE radar_sources SET enabled=$1 WHERE id=$2", [
        enabled ? 1 : 0,
        id,
      ]);
    },
    async remove(id) {
      return transaction(async (client) => {
        const source = (
          await client.query(
            "SELECT * FROM radar_sources WHERE id=$1 FOR UPDATE",
            [id],
          )
        ).rows[0];
        if (Number(source?.lease_until) > Date.now())
          throw new Error("正在检查，请稍后再删除");
        await client.query("DELETE FROM radar_links WHERE source_id=$1", [id]);
        await client.query(
          "UPDATE radar_runs SET source_id=NULL WHERE source_id=$1",
          [id],
        );
        await client.query("DELETE FROM radar_sources WHERE id=$1", [id]);
      });
    },
    async recover() {
      return transaction(async (client) => {
        const expired = (
          await client.query(
            "SELECT id,lock_id FROM radar_sources WHERE lock_id IS NOT NULL AND lease_until<=$1 FOR UPDATE",
            [Date.now()],
          )
        ).rows;
        if (!expired.length) return;
        await client.query(
          "UPDATE radar_runs SET status='error',finished=$1,error='检查超时或函数中断，请重试' WHERE status='running' AND id=ANY($2::text[])",
          [new Date().toISOString(), expired.map((x) => x.lock_id)],
        );
        await client.query(
          "UPDATE radar_sources SET lock_id=NULL,lease_until=0,last_error='检查超时或函数中断，请重试' WHERE id=ANY($1::text[])",
          [expired.map((x) => x.id)],
        );
      });
    },
    async claim(id, kind) {
      return transaction(async (client) => {
        const runId = randomUUID(),
          now = Date.now();
        const source = (
          await client.query(
            `UPDATE radar_sources SET lock_id=$1,lease_until=$2 WHERE id=$3 AND lease_until<=$4 ${kind === "auto" ? "AND enabled=1 AND (last_auto_day IS NULL OR last_auto_day<>$5)" : ""} RETURNING *`,
            [
              runId,
              now + 6 * 60000,
              id,
              now,
              ...(kind === "auto" ? [beijingDay()] : []),
            ],
          )
        ).rows[0];
        if (!source) return null;
        await client.query(
          "INSERT INTO radar_runs(id,source_id,source_name,started,status,kind) VALUES($1,$2,$3,$4,'running',$5)",
          [runId, id, source.name, new Date().toISOString(), kind],
        );
        return { source, runId, kind };
      });
    },
    async complete(job, items) {
      const { source, runId, kind } = job;
      const rows = [
        ...new Map(
          items.map((item) => [
            item.url,
            {
              url: item.url,
              domain: domainOf(item.url),
              lastmod: item.lastmod ?? null,
            },
          ]),
        ).values(),
      ];
      const payload = JSON.stringify(rows);
      return transaction(async (client) => {
        // Global domain novelty must be decided once across concurrent sources.
        await globalLock(client);
        const current = (
          await client.query(
            "SELECT * FROM radar_sources WHERE id=$1 FOR UPDATE",
            [source.id],
          )
        ).rows[0];
        if (
          !current ||
          current.lock_id !== runId ||
          Number(current.lease_until) <= Date.now()
        )
          throw new Error("检查锁已过期，请重试");
        const baseline = Number(!current.initialized),
          now = new Date().toISOString(),
          day = beijingDay();
        const counts = (
          await client.query(
            `WITH incoming AS (
          SELECT url,domain,lastmod,row_number() OVER(PARTITION BY domain ORDER BY url) AS position
          FROM jsonb_to_recordset($1::jsonb) AS input(url text,domain text,lastmod text)
        ), inserted AS (
          INSERT INTO radar_links(source_id,url,domain,lastmod,first_seen,day,baseline,is_new_domain)
          SELECT $2,i.url,i.domain,i.lastmod,$3,$4,$5,CASE WHEN $5=0 AND d.domain IS NULL AND i.position=1 THEN 1 ELSE 0 END
          FROM incoming i LEFT JOIN radar_domains d ON d.domain=i.domain
          ON CONFLICT(source_id,url) DO NOTHING RETURNING is_new_domain
        ) SELECT count(*)::integer AS added,coalesce(sum(is_new_domain),0)::integer AS new_domains FROM inserted`,
            [payload, source.id, now, day, baseline],
          )
        ).rows[0];
        await client.query(
          "UPDATE radar_links l SET lastmod=i.lastmod FROM jsonb_to_recordset($1::jsonb) AS i(url text,lastmod text) WHERE l.source_id=$2 AND l.url=i.url",
          [payload, source.id],
        );
        await client.query(
          "INSERT INTO radar_domains(domain,first_seen) SELECT DISTINCT domain,$2 FROM jsonb_to_recordset($1::jsonb) AS input(domain text) ON CONFLICT(domain) DO NOTHING",
          [payload, now],
        );
        const added = baseline ? 0 : counts.added,
          newDomains = baseline ? 0 : counts.new_domains;
        await client.query(
          "UPDATE radar_sources SET initialized=1,last_checked=$1,last_error=NULL,lock_id=NULL,lease_until=0,last_auto_day=CASE WHEN $2='auto' THEN $3 ELSE last_auto_day END WHERE id=$4",
          [now, kind, day, source.id],
        );
        await client.query(
          "UPDATE radar_runs SET status=$1,finished=$2,added=$3,new_domains=$4,total=$5 WHERE id=$6",
          [
            baseline ? "baseline" : "success",
            now,
            added,
            newDomains,
            rows.length,
            runId,
          ],
        );
        return { baseline: !!baseline, added, newDomains, total: rows.length };
      });
    },
    async fail(job, message) {
      return transaction(async (client) => {
        const now = new Date().toISOString();
        // Lock source before its run, matching claim/recover/complete lock order.
        await client.query(
          "UPDATE radar_sources SET last_checked=$1,last_error=$2,lock_id=NULL,lease_until=0 WHERE id=$3 AND lock_id=$4",
          [now, message, job.source.id, job.runId],
        );
        await client.query(
          "UPDATE radar_runs SET status='error',finished=$1,error=$2 WHERE id=$3 AND status='running'",
          [now, message, job.runId],
        );
      });
    },
    async state(day = beijingDay()) {
      await store.recover();
      const sources = await store.sources();
      const [links, stats, runs] = await Promise.all([
        query(
          "SELECT l.*,s.name AS source_name FROM radar_links l JOIN radar_sources s ON s.id=l.source_id WHERE day=$1 AND baseline=0 ORDER BY first_seen DESC,url LIMIT 1000",
          [day],
        ),
        query(
          "SELECT count(*)::integer AS links,count(DISTINCT CASE WHEN is_new_domain=1 THEN domain END)::integer AS domains FROM radar_links WHERE day=$1 AND baseline=0",
          [day],
        ),
        query("SELECT * FROM radar_runs ORDER BY started DESC LIMIT 100"),
      ]);
      return {
        sources: sources.map(
          ({ lock_id, lease_until, created_seq, ...item }) => item,
        ),
        links: links.rows,
        stats: stats.rows[0],
        runs: runs.rows,
        active: sources
          .filter((s) => Number(s.lease_until) > Date.now())
          .map((s) => s.id),
        today: beijingDay(),
        day,
        nextCheck: nextCheck(),
        scheduleEnabled: await store.enabled(),
        runtime: "vercel",
        databaseProvider: "neon",
        schedulePrecision: "hour",
        authenticated: true,
        recordLimit: 1000,
      };
    },
  };
  return installKeywordStore(store, {
    query,
    postgres: true,
    transaction: (fn) =>
      transaction((client) => fn((sql, args = []) => client.query(sql, args))),
  });
}
