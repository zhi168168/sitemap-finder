import { randomUUID } from "node:crypto";
import {
  keywordOf,
  AI_REQUEST_TIMEOUT_MS,
  AI_CONCURRENCY,
} from "./keywords.mjs";
import { beijingDay } from "./time.mjs";

export function keywordSchema(prefix = "") {
  return `CREATE TABLE IF NOT EXISTS ${prefix}keyword_analysis(keyword TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'pending',analysis TEXT,model TEXT,updated TEXT,last_error TEXT,attempts INTEGER NOT NULL DEFAULT 0,priority INTEGER NOT NULL DEFAULT 0,lease_id TEXT,lease_until BIGINT NOT NULL DEFAULT 0,retry_after BIGINT NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS ${prefix}keyword_links(source_id TEXT NOT NULL,url TEXT NOT NULL,keyword TEXT NOT NULL,PRIMARY KEY(source_id,url));
  CREATE INDEX IF NOT EXISTS ${prefix}keyword_links_keyword ON ${prefix}keyword_links(keyword);
  CREATE INDEX IF NOT EXISTS ${prefix}keyword_queue ON ${prefix}keyword_analysis(status,priority,retry_after);
  CREATE TABLE IF NOT EXISTS ${prefix}keyword_worker(id INTEGER PRIMARY KEY,lease_id TEXT,lease_until BIGINT NOT NULL DEFAULT 0);`;
}

// query returns {rows}; transaction supplies a query function with that same shape.
export function installKeywordStore(
  store,
  { query, transaction, postgres = false },
) {
  const prefix = postgres ? "radar_" : "";
  const a = prefix + "keyword_analysis",
    mapped = prefix + "keyword_links",
    links = prefix + "links";
  const bind = (n) => (postgres ? `$${n}` : "?");
  store.recordAnalysisDispatch = (error = null) =>
    query(
      `INSERT INTO ${prefix}settings(key,value) VALUES('ai_dispatch',${bind(1)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [JSON.stringify({ error, updated: new Date().toISOString() })],
    );
  store.deferAnalysisRetry = () =>
    query(
      `INSERT INTO ${prefix}settings(key,value) VALUES('ai_retry_after',${bind(1)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [String(Date.now() + 600000)],
    );
  store.analysisDays = async () => {
    const row = (
      await query(`SELECT value FROM ${prefix}settings WHERE key='ai_days'`)
    ).rows[0];
    return row ? Number(row.value) : 30;
  };
  store.setAnalysisDays = async (days) => {
    if (![0, 7, 30, 90].includes(days)) throw new TypeError("分析范围无效");
    await query(
      `INSERT INTO ${prefix}settings(key,value) VALUES('ai_days',${bind(1)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [String(days)],
    );
  };
  async function scope(alias) {
    const days = await store.analysisDays();
    if (!days) return "1=1";
    const cutoff = beijingDay(new Date(Date.now() - (days - 1) * 86400000));
    // lastmod is supplied by the sitemap; missing dates fall back to discovery.
    const date = `CASE WHEN length(l.lastmod)>=10 AND substr(l.lastmod,5,1)='-' AND substr(l.lastmod,8,1)='-' THEN substr(l.lastmod,1,10) ELSE l.day END`;
    return `EXISTS (SELECT 1 FROM ${mapped} m JOIN ${links} l ON l.source_id=m.source_id AND l.url=m.url WHERE m.keyword=${alias}.keyword AND ${date}>='${cutoff}')`;
  }
  store.acquireAnalysisWorker = async () => {
    const id = randomUUID();
    // Slot 1 is the existing worker lease. Keep it intact during upgrades.
    for (let slot = 1; slot <= AI_CONCURRENCY; slot++) {
      const rows = (
        await query(
          `INSERT INTO ${prefix}keyword_worker(id,lease_id,lease_until) VALUES(${bind(1)},${bind(2)},${bind(3)}) ON CONFLICT(id) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until WHERE ${prefix}keyword_worker.lease_until<=${bind(4)} RETURNING lease_id`,
          [slot, id, Date.now() + 330000, Date.now()],
        )
      ).rows;
      if (rows[0]) return rows[0].lease_id;
    }
    return null;
  };
  store.releaseAnalysisWorker = (id) =>
    query(
      `UPDATE ${prefix}keyword_worker SET lease_until=0 WHERE lease_id=${bind(1)}`,
      [id],
    );
  store.enqueueKeywords = async (sourceId, items, priority = 10) => {
    for (let offset = 0; offset < items.length; offset += 250) {
      const chunk = items.slice(offset, offset + 250);
      const saved = (
        await query(
          `SELECT url,baseline,first_seen FROM ${links} WHERE source_id=${bind(1)} AND url IN (${chunk.map((_, i) => bind(i + 2)).join(",")})`,
          [sourceId, ...chunk.map((item) => item.url)],
        )
      ).rows;
      const byUrl = new Map(saved.map((row) => [row.url, row]));
      const rows = chunk
        .filter((item) => byUrl.has(item.url))
        .map((item) => ({
          sourceId,
          url: item.url,
          keyword: keywordOf(item.url),
          priority:
            priority > 0 && !Number(byUrl.get(item.url).baseline)
              ? Math.floor(Date.parse(byUrl.get(item.url).first_seen) / 1000)
              : 0,
        }));
      if (!rows.length) continue;
      await transaction(async (q) => {
        const args = [],
          values = rows.map((row) => {
            const start = args.length;
            args.push(row.sourceId, row.url, row.keyword);
            return `(${bind(start + 1)},${bind(start + 2)},${bind(start + 3)})`;
          });
        await q(
          `INSERT INTO ${mapped}(source_id,url,keyword) VALUES ${values.join(",")} ON CONFLICT(source_id,url) DO NOTHING`,
          args,
        );
        const priorities = new Map();
        for (const row of rows)
          if (row.keyword)
            priorities.set(
              row.keyword,
              Math.max(row.priority, priorities.get(row.keyword) || 0),
            );
        const keywords = [...priorities.keys()];
        if (keywords.length) {
          const vals = [],
            values = keywords.map((keyword) => {
              const start = vals.length;
              vals.push(keyword, priorities.get(keyword));
              return `(${bind(start + 1)},${bind(start + 2)})`;
            });
          await q(
            `INSERT INTO ${a}(keyword,priority) VALUES ${values.join(",")} ON CONFLICT(keyword) DO UPDATE SET priority=CASE WHEN excluded.priority>${a}.priority THEN excluded.priority ELSE ${a}.priority END`,
            vals,
          );
        }
      });
    }
  };
  store.seedKeywords = async (limit = 1000) => {
    const rows = (
      await query(
        `SELECT l.source_id,l.url,l.baseline FROM ${links} l LEFT JOIN ${mapped} m ON m.source_id=l.source_id AND m.url=l.url WHERE m.url IS NULL ORDER BY l.baseline,l.first_seen DESC,l.source_id,l.url LIMIT ${bind(1)}`,
        [limit],
      )
    ).rows;
    for (const id of new Set(rows.map((row) => row.source_id))) {
      for (const baseline of [0, 1])
        await store.enqueueKeywords(
          id,
          rows.filter(
            (row) => row.source_id === id && Number(row.baseline) === baseline,
          ),
          baseline ? 0 : 10,
        );
    }
    return rows.length;
  };
  store.enrichKeywords = async (result) => {
    const keywords = [
      ...new Set(result.links.map((row) => keywordOf(row.url)).filter(Boolean)),
    ];
    const cached = keywords.length
      ? (
          await query(
            `SELECT keyword,status,analysis,model,updated,last_error FROM ${a} WHERE keyword IN (${keywords.map((_, i) => bind(i + 1)).join(",")})`,
            keywords,
          )
        ).rows
      : [];
    const byKeyword = new Map(cached.map((row) => [row.keyword, row]));
    return {
      ...result,
      links: result.links.map((row) => {
        const keyword = keywordOf(row.url),
          cached = byKeyword.get(keyword);
        let analysis = null;
        try {
          analysis = cached?.analysis ? JSON.parse(cached.analysis) : null;
        } catch {}
        return {
          ...row,
          keyword,
          analysis_status: cached?.status || (keyword ? "pending" : "skipped"),
          ai_analysis: analysis,
          analysis_model: cached?.model || null,
          analysis_updated: cached?.updated || null,
          analysis_error: cached?.last_error || null,
        };
      }),
    };
  };
  store.keywordStatus = async () => {
    const scoped = await scope(a);
    const rows = (
      await query(
        `SELECT status,count(*) AS n FROM ${a} WHERE ${scoped} GROUP BY status`,
      )
    ).rows;
    const counts = { pending: 0, running: 0, done: 0, error: 0 };
    for (const row of rows) counts[row.status] = Number(row.n);
    const unqueued = Number(
      (
        await query(
          `SELECT count(*) AS n FROM ${links} l LEFT JOIN ${mapped} m ON m.source_id=l.source_id AND m.url=l.url WHERE m.url IS NULL`,
        )
      ).rows[0].n,
    );
    const ready = Number(
      (
        await query(
          `SELECT count(*) AS n FROM ${a} WHERE ${scoped} AND (status='pending' OR status='running' OR (status='error' AND attempts<3 AND retry_after<=${bind(1)})) AND lease_until<=${bind(2)}`,
          [Date.now(), Date.now()],
        )
      ).rows[0].n,
    );
    const lastError =
      (
        await query(
          `SELECT last_error FROM ${a} WHERE ${scoped} AND status='error' ORDER BY retry_after DESC LIMIT 1`,
        )
      ).rows[0]?.last_error || null;
    const activeWorkers = Number(
      (
        await query(
          `SELECT count(*) AS n FROM ${prefix}keyword_worker WHERE lease_until>${bind(1)}`,
          [Date.now()],
        )
      ).rows[0].n,
    );
    let dispatch = {};
    try {
      dispatch = JSON.parse(
        (
          await query(
            `SELECT value FROM ${prefix}settings WHERE key='ai_dispatch'`,
          )
        ).rows[0]?.value || "{}",
      );
    } catch {}
    return {
      ...counts,
      unqueued,
      ready,
      lastError,
      activeWorkers,
      dispatchError: dispatch.error || null,
      dispatchUpdated: dispatch.updated || null,
      retryAfter: Number(
        (
          await query(
            `SELECT value FROM ${prefix}settings WHERE key='ai_retry_after'`,
          )
        ).rows[0]?.value || 0,
      ),
      days: await store.analysisDays(),
    };
  };
  store.claimKeywords = async (limit = 10) => {
    const now = Date.now(),
      leaseId = randomUUID();
    // One atomic UPDATE, with an outer eligibility check so simultaneous
    // functions cannot steal a lease after waiting on another writer.
    const eligible = `${await scope(a)} AND (status='pending' OR (status='error' AND attempts<3 AND retry_after<=${now}) OR (status='running' AND lease_until<=${now})) AND lease_until<=${now}`;
    return (
      await query(
        `UPDATE ${a} SET status='running',attempts=attempts+1,lease_id=${bind(1)},lease_until=${bind(2)} WHERE keyword IN (SELECT keyword FROM ${a} WHERE ${eligible} ORDER BY priority DESC,keyword LIMIT ${bind(3)}${postgres ? " FOR UPDATE SKIP LOCKED" : ""}) AND ${eligible} RETURNING keyword,lease_id`,
        [leaseId, now + AI_REQUEST_TIMEOUT_MS + 60000, limit],
      )
    ).rows;
  };
  store.finishKeyword = (job, result, model) =>
    query(
      `UPDATE ${a} SET status='done',analysis=${bind(1)},model=${bind(2)},updated=${bind(3)},last_error=NULL,lease_id=NULL,lease_until=0 WHERE keyword=${bind(4)} AND lease_id=${bind(5)}`,
      [
        JSON.stringify(result),
        model,
        new Date().toISOString(),
        job.keyword,
        job.lease_id,
      ],
    );
  store.failKeyword = (job, message) =>
    query(
      `UPDATE ${a} SET status='error',last_error=${bind(1)},retry_after=${bind(2)},lease_id=NULL,lease_until=0 WHERE keyword=${bind(3)} AND lease_id=${bind(4)}`,
      [message, Date.now() + 600000, job.keyword, job.lease_id],
    );
  store.retryKeywords = () =>
    query(
      `UPDATE ${a} SET status='pending',attempts=0,retry_after=0 WHERE status='error'`,
    );
  return store;
}
