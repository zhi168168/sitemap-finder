import { randomUUID } from "node:crypto";
import { domainOf } from "./crawler.mjs";
import { beijingDay, nextCheck } from "./time.mjs";
import { historyQuery, historyResult } from "./link-history.mjs";
import { keywordSchema, installKeywordStore } from "./keyword-store.mjs";

// The cloud schema is separate from the local SQLite database. Each operation
// goes to the durable database; neither locks nor data depend on a warm function.
export async function openCloudStore(client) {
  const execute = (sql, args = []) => client.execute({ sql, args });
  await client.batch(
    [
      ...keywordSchema()
        .split(";")
        .filter((sql) => sql.trim()),
      `CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL UNIQUE,enabled INTEGER NOT NULL DEFAULT 1,initialized INTEGER NOT NULL DEFAULT 0,last_checked TEXT,last_error TEXT,last_auto_day TEXT,lock_id TEXT,lease_until INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS links(source_id TEXT NOT NULL,url TEXT NOT NULL,domain TEXT NOT NULL,lastmod TEXT,first_seen TEXT NOT NULL,day TEXT NOT NULL,baseline INTEGER NOT NULL,is_new_domain INTEGER NOT NULL,PRIMARY KEY(source_id,url))`,
      `CREATE INDEX IF NOT EXISTS links_day ON links(day,baseline)`,
      `CREATE TABLE IF NOT EXISTS domains(domain TEXT PRIMARY KEY,first_seen TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,source_id TEXT,source_name TEXT NOT NULL,started TEXT NOT NULL,finished TEXT,status TEXT NOT NULL,added INTEGER NOT NULL DEFAULT 0,new_domains INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,error TEXT,kind TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS staging(run_id TEXT NOT NULL,url TEXT NOT NULL,domain TEXT NOT NULL,lastmod TEXT,PRIMARY KEY(run_id,url))`,
      `CREATE INDEX IF NOT EXISTS staging_domains ON staging(run_id,domain,url)`,
    ],
    "write",
  );
  const one = async (sql, args = []) => (await execute(sql, args)).rows[0];
  async function transaction(fn) {
    const tx = await client.transaction("write");
    try {
      const value = await fn(tx);
      await tx.commit();
      return value;
    } catch (e) {
      await tx.rollback();
      throw e;
    } finally {
      tx.close();
    }
  }
  const store = {
    async history(params) {
      const q = historyQuery(params);
      const [count, list] = await client.batch([q.count, q.list], "read");
      return store.enrichKeywords(
        historyResult(q, count.rows[0].total, list.rows),
      );
    },
    async sources() {
      return (
        await execute(
          "SELECT *, (SELECT count(*) FROM links WHERE source_id=sources.id) AS total FROM sources ORDER BY rowid DESC",
        )
      ).rows;
    },
    source: (id) => one("SELECT * FROM sources WHERE id=?", [id]),
    async enabled() {
      return (
        (await one("SELECT value FROM settings WHERE key='schedule'"))
          ?.value !== "off"
      );
    },
    async setEnabled(enabled) {
      await execute(
        "INSERT INTO settings(key,value) VALUES('schedule',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [enabled ? "on" : "off"],
      );
    },
    async add(name, url) {
      return transaction(async (tx) => {
        const count = (await tx.execute("SELECT count(*) AS n FROM sources"))
          .rows[0].n;
        if (Number(count) >= 10)
          throw new Error(
            "Vercel 版最多添加 10 个来源；更多来源请使用常驻服务器版",
          );
        const id = randomUUID();
        await tx.execute({
          sql: "INSERT INTO sources(id,name,url) VALUES(?,?,?)",
          args: [id, name, url],
        });
        return id;
      });
    },
    async toggle(id, enabled) {
      await execute("UPDATE sources SET enabled=? WHERE id=?", [
        enabled ? 1 : 0,
        id,
      ]);
    },
    async remove(id) {
      return transaction(async (tx) => {
        const result = await tx.execute({
          sql: "SELECT lease_until FROM sources WHERE id=?",
          args: [id],
        });
        if (Number(result.rows[0]?.lease_until) > Date.now())
          throw new Error("正在检查，请稍后再删除");
        await tx.batch([
          { sql: "DELETE FROM links WHERE source_id=?", args: [id] },
          {
            sql: "UPDATE runs SET source_id=NULL WHERE source_id=?",
            args: [id],
          },
          { sql: "DELETE FROM sources WHERE id=?", args: [id] },
        ]);
      });
    },
    async recover() {
      const now = Date.now(),
        timestamp = new Date().toISOString();
      await client.batch(
        [
          {
            sql: "UPDATE runs SET status='error',finished=?,error='检查超时或函数中断，请重试' WHERE status='running' AND id IN (SELECT lock_id FROM sources WHERE lease_until<=?)",
            args: [timestamp, now],
          },
          {
            sql: "DELETE FROM staging WHERE run_id IN (SELECT lock_id FROM sources WHERE lease_until<=?)",
            args: [now],
          },
          {
            sql: "UPDATE sources SET lock_id=NULL,lease_until=0,last_error='检查超时或函数中断，请重试' WHERE lock_id IS NOT NULL AND lease_until<=?",
            args: [now],
          },
        ],
        "write",
      );
    },
    async claim(id, kind) {
      return transaction(async (tx) => {
        const runId = randomUUID(),
          now = Date.now();
        const result = await tx.execute({
          sql: `UPDATE sources SET lock_id=?,lease_until=? WHERE id=? AND lease_until<=? ${kind === "auto" ? "AND enabled=1 AND (last_auto_day IS NULL OR last_auto_day<>?)" : ""}`,
          args: [
            runId,
            now + 6 * 60000,
            id,
            now,
            ...(kind === "auto" ? [beijingDay()] : []),
          ],
        });
        if (!result.rowsAffected) return null;
        const source = (
          await tx.execute({
            sql: "SELECT * FROM sources WHERE id=?",
            args: [id],
          })
        ).rows[0];
        await tx.execute({
          sql: "INSERT INTO runs(id,source_id,source_name,started,status,kind) VALUES(?,?,?,?,'running',?)",
          args: [runId, id, source.name, new Date().toISOString(), kind],
        });
        return { source, runId, kind };
      });
    },
    async complete(job, items) {
      const { source, runId, kind } = job;
      // Staging writes are invisible to the UI. Only the final transaction
      // publishes links, domains and the baseline flag together.
      for (let offset = 0; offset < items.length; offset += 100) {
        await client.batch(
          items.slice(offset, offset + 100).map((item) => ({
            sql: "INSERT OR IGNORE INTO staging(run_id,url,domain,lastmod) VALUES(?,?,?,?)",
            args: [runId, item.url, domainOf(item.url), item.lastmod ?? null],
          })),
          "write",
        );
      }
      return transaction(async (tx) => {
        const current = (
          await tx.execute({
            sql: "SELECT * FROM sources WHERE id=?",
            args: [source.id],
          })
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
          await tx.execute({
            sql: "SELECT count(*) AS added,count(DISTINCT CASE WHEN domains.domain IS NULL THEN staging.domain END) AS new_domains FROM staging LEFT JOIN links ON links.source_id=? AND links.url=staging.url LEFT JOIN domains ON domains.domain=staging.domain WHERE run_id=? AND links.url IS NULL",
            args: [source.id, runId],
          })
        ).rows[0];
        const added = baseline ? 0 : Number(counts.added),
          newDomains = baseline ? 0 : Number(counts.new_domains);
        // One deterministic representative link per new domain, even when a
        // sitemap includes multiple pages on that domain in the same run.
        await tx.execute({
          sql: `INSERT OR IGNORE INTO links(source_id,url,domain,lastmod,first_seen,day,baseline,is_new_domain)
          SELECT ?,s.url,s.domain,s.lastmod,?,?,?,CASE WHEN ?=0 AND d.domain IS NULL AND s.url=(SELECT min(s2.url) FROM staging s2 WHERE s2.run_id=s.run_id AND s2.domain=s.domain) THEN 1 ELSE 0 END
          FROM staging s LEFT JOIN domains d ON d.domain=s.domain WHERE s.run_id=?`,
          args: [source.id, now, day, baseline, baseline, runId],
        });
        await tx.execute({
          sql: "UPDATE links SET lastmod=(SELECT s.lastmod FROM staging s WHERE s.run_id=? AND s.url=links.url) WHERE source_id=? AND url IN (SELECT url FROM staging WHERE run_id=?)",
          args: [runId, source.id, runId],
        });
        await tx.batch([
          {
            sql: "INSERT OR IGNORE INTO domains(domain,first_seen) SELECT DISTINCT domain,? FROM staging WHERE run_id=?",
            args: [now, runId],
          },
          {
            sql: "UPDATE sources SET initialized=1,last_checked=?,last_error=NULL,lock_id=NULL,lease_until=0,last_auto_day=CASE WHEN ?='auto' THEN ? ELSE last_auto_day END WHERE id=?",
            args: [now, kind, day, source.id],
          },
          {
            sql: "UPDATE runs SET status=?,finished=?,added=?,new_domains=?,total=? WHERE id=?",
            args: [
              baseline ? "baseline" : "success",
              now,
              added,
              newDomains,
              items.length,
              runId,
            ],
          },
          { sql: "DELETE FROM staging WHERE run_id=?", args: [runId] },
        ]);
        return { baseline: !!baseline, added, newDomains, total: items.length };
      });
    },
    async fail(job, message) {
      // Never forward a database transport exception: it may contain credentials.
      const { source, runId } = job,
        now = new Date().toISOString();
      await client.batch(
        [
          {
            sql: "UPDATE runs SET status='error',finished=?,error=? WHERE id=? AND status='running'",
            args: [now, message, runId],
          },
          {
            sql: "UPDATE sources SET last_checked=?,last_error=?,lock_id=NULL,lease_until=0 WHERE id=? AND lock_id=?",
            args: [now, message, source.id, runId],
          },
          { sql: "DELETE FROM staging WHERE run_id=?", args: [runId] },
        ],
        "write",
      );
    },
    async state(day = beijingDay()) {
      await store.recover();
      const results = await client.batch(
        [
          {
            sql: "SELECT links.*,sources.name AS source_name FROM links JOIN sources ON sources.id=links.source_id WHERE day=? AND baseline=0 ORDER BY first_seen DESC,url LIMIT 1000",
            args: [day],
          },
          {
            sql: "SELECT count(*) AS links,count(DISTINCT CASE WHEN is_new_domain=1 THEN domain END) AS domains FROM links WHERE day=? AND baseline=0",
            args: [day],
          },
          "SELECT * FROM runs ORDER BY started DESC LIMIT 100",
        ],
        "read",
      );
      const sources = await store.sources();
      return {
        sources: sources.map(({ lock_id, lease_until, ...source }) => source),
        links: results[0].rows,
        stats: results[1].rows[0],
        runs: results[2].rows,
        active: sources
          .filter((s) => Number(s.lease_until) > Date.now())
          .map((s) => s.id),
        today: beijingDay(),
        day,
        nextCheck: nextCheck(),
        scheduleEnabled: await store.enabled(),
        runtime: "vercel",
        schedulePrecision: "hour",
        authenticated: true,
        recordLimit: 1000,
      };
    },
  };
  return installKeywordStore(store, {
    query: execute,
    transaction: (fn) =>
      transaction((tx) => fn((sql, args = []) => tx.execute({ sql, args }))),
  });
}
