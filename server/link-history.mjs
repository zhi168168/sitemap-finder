// Share the same filters across local SQLite, Turso and PostgreSQL.
export function historyQuery(params = new URLSearchParams(), postgres = false) {
  const day = params.get("day") || "";
  if (
    day &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      Number.isNaN(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day)
  )
    throw new TypeError("日期格式应为有效的 YYYY-MM-DD");
  const dateField = params.get("dateField") || "lastmod";
  if (!["lastmod", "first_seen"].includes(dateField))
    throw new TypeError("日期依据无效");
  const page = Number(params.get("page") || 1);
  const pageSize = Number(params.get("pageSize") || 100);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000 ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 500
  )
    throw new TypeError("分页参数无效");
  const source = params.get("source") || "";
  const search = (params.get("q") || "").trim();
  if (source.length > 120 || search.length > 500)
    throw new TypeError("筛选条件过长");
  const args = [],
    where = [];
  const bind = (value) => {
    args.push(value);
    return postgres ? `$${args.length}` : "?";
  };
  if (source) where.push(`l.source_id=${bind(source)}`);
  if (day)
    where.push(
      `${dateField === "lastmod" ? "substr(l.lastmod,1,10)" : "l.day"}=${bind(day)}`,
    );
  if (search) {
    const pattern = `%${search.toLowerCase().replace(/[!%_]/g, "!$&")}%`;
    where.push(
      `(lower(l.url) LIKE ${bind(pattern)} ESCAPE '!' OR lower(l.domain) LIKE ${bind(pattern)} ESCAPE '!' OR lower(s.name) LIKE ${bind(pattern)} ESCAPE '!' OR lower(replace(replace(l.url,'-',' '),'_',' ')) LIKE ${bind(pattern)} ESCAPE '!')`,
    );
  }
  const from = `FROM ${postgres ? "radar_links" : "links"} l JOIN ${postgres ? "radar_sources" : "sources"} s ON s.id=l.source_id${where.length ? " WHERE " + where.join(" AND ") : ""}`;
  const count = { sql: `SELECT count(*) AS total ${from}`, args: [...args] };
  const order =
    dateField === "lastmod"
      ? "CASE WHEN l.lastmod IS NULL OR l.lastmod='' THEN 1 ELSE 0 END,l.lastmod DESC,l.first_seen DESC"
      : "l.first_seen DESC";
  const sql = `SELECT l.*,s.name AS source_name ${from} ORDER BY ${order},l.source_id,l.url LIMIT ${bind(pageSize)} OFFSET ${bind((page - 1) * pageSize)}`;
  return { count, list: { sql, args }, page, pageSize };
}

export function historyResult(query, total, rows) {
  return {
    links: rows,
    total: Number(total),
    page: query.page,
    pageSize: query.pageSize,
  };
}
