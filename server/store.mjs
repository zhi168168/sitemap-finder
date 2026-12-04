import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { domainOf } from "./crawler.mjs";
import { beijingDay } from "./time.mjs";
import { historyQuery, historyResult } from "./link-history.mjs";
import { keywordSchema, installKeywordStore } from "./keyword-store.mjs";
export { beijingDay, nextCheck } from "./time.mjs";
export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL UNIQUE,enabled INTEGER NOT NULL DEFAULT 1,initialized INTEGER NOT NULL DEFAULT 0,last_checked TEXT,last_error TEXT,last_auto_day TEXT);
  CREATE TABLE IF NOT EXISTS links(source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,url TEXT NOT NULL,domain TEXT NOT NULL,lastmod TEXT,first_seen TEXT NOT NULL,day TEXT NOT NULL,baseline INTEGER NOT NULL,is_new_domain INTEGER NOT NULL,PRIMARY KEY(source_id,url));
  CREATE TABLE IF NOT EXISTS domains(domain TEXT PRIMARY KEY,first_seen TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,source_name TEXT NOT NULL,started TEXT NOT NULL,finished TEXT,status TEXT NOT NULL,added INTEGER NOT NULL DEFAULT 0,new_domains INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,error TEXT,kind TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
  db.exec(keywordSchema());
  db.prepare(
    "UPDATE runs SET status='error',error='服务重启中断了检查，请重试',finished=? WHERE status='running'",
  ).run(new Date().toISOString());
  const store = {
    db,
    history(params) {
      const q = historyQuery(params);
      return store.enrichKeywords(
        historyResult(
          q,
          db.prepare(q.count.sql).get(...q.count.args).total,
          db.prepare(q.list.sql).all(...q.list.args),
        ),
      );
    },
    sources: () =>
      db
        .prepare(
          "SELECT *, (SELECT count(*) FROM links WHERE source_id=sources.id) AS total FROM sources ORDER BY rowid DESC",
        )
        .all(),
    source: (id) => db.prepare("SELECT * FROM sources WHERE id=?").get(id),
    add(name, url) {
      const id = randomUUID();
      db.prepare("INSERT INTO sources(id,name,url) VALUES(?,?,?)").run(
        id,
        name,
        url,
      );
      return id;
    },
    start(source, kind) {
      const id = randomUUID();
      db.prepare(
        "INSERT INTO runs(id,source_id,source_name,started,status,kind) VALUES(?,?,?,?,'running',?)",
      ).run(id, source.id, source.name, new Date().toISOString(), kind);
      return id;
    },
    commit(source, items, runId, kind) {
      const now = new Date().toISOString(),
        day = beijingDay(),
        baseline = !source.initialized;
      let added = 0,
        newDomains = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        const insert = db.prepare(
          "INSERT OR IGNORE INTO links(source_id,url,domain,lastmod,first_seen,day,baseline,is_new_domain) VALUES(?,?,?,?,?,?,?,?)",
        );
        const domainInsert = db.prepare(
          "INSERT OR IGNORE INTO domains(domain,first_seen) VALUES(?,?)",
        );
        for (const item of items) {
          const domain = domainOf(item.url);
          const isNew = Number(domainInsert.run(domain, now).changes) > 0;
          const result = insert.run(
            source.id,
            item.url,
            domain,
            item.lastmod,
            now,
            day,
            Number(baseline),
            Number(!baseline && isNew),
          );
          if (result.changes && !baseline) {
            added++;
            if (isNew) newDomains++;
          }
          if (!result.changes)
            db.prepare(
              "UPDATE links SET lastmod=? WHERE source_id=? AND url=?",
            ).run(item.lastmod ?? null, source.id, item.url);
        }
        db.prepare(
          "UPDATE sources SET initialized=1,last_checked=?,last_error=NULL,last_auto_day=CASE WHEN ?='auto' THEN ? ELSE last_auto_day END WHERE id=?",
        ).run(now, kind, day, source.id);
        db.prepare(
          "UPDATE runs SET status=?,finished=?,added=?,new_domains=?,total=? WHERE id=?",
        ).run(
          baseline ? "baseline" : "success",
          now,
          added,
          newDomains,
          items.length,
          runId,
        );
        db.exec("COMMIT");
        return { added, newDomains, total: items.length, baseline };
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    fail(source, id, error) {
      const now = new Date().toISOString();
      db.prepare(
        "UPDATE runs SET status='error',finished=?,error=? WHERE id=?",
      ).run(now, error, id);
      db.prepare(
        "UPDATE sources SET last_checked=?,last_error=? WHERE id=?",
      ).run(now, error, source.id);
    },
  };
  const query = (sql, args = []) => ({ rows: db.prepare(sql).all(...args) });
  let queue = Promise.resolve();
  return installKeywordStore(store, {
    query,
    transaction(fn) {
      const next = queue.then(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const value = await fn(query);
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
      queue = next.catch(() => {});
      return next;
    },
  });
}
