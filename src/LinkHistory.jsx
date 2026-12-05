import React, { useEffect, useRef, useState } from "react";
import { requestApi as api } from "./api.js";
import "./history.css";
import KeywordAnalysisPanel, {
  KeywordAnalysisCell,
} from "./KeywordAnalysis.jsx";

const discoveredAt = (value) =>
  new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
const csvCell = (value) =>
  '"' +
  String(value ?? "")
    .replace(/"/g, '""')
    .replace(/^[=+@-]/, "'$&") +
  '"';

export default function LinkHistory({ sources, initialSource = "", revision }) {
  const [source, setSource] = useState(initialSource);
  const [dateField, setDateField] = useState("lastmod");
  const [day, setDay] = useState("");
  const [analysis, setAnalysis] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const loadedParams = useRef(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const [retry, setRetry] = useState(0);
  const params = new URLSearchParams({
    source,
    dateField,
    day,
    analysis,
    q: search,
    page: String(page),
  }).toString();
  useEffect(() => {
    let current = true;
    const silent = loadedParams.current === params;
    if (!silent) setLoading(true);
    setError("");
    setRefreshError("");
    const timer = setTimeout(() => {
      api("links?" + params)
        .then((value) => {
          if (!current) return;
          const lastPage = Math.max(1, Math.ceil(value.total / value.pageSize));
          if (page > lastPage) {
            setPage(lastPage);
            return;
          }
          setResult(value);
          loadedParams.current = params;
        })
        .catch((e) => {
          if (current) (silent ? setRefreshError : setError)(e.message);
        })
        .finally(() => {
          if (current) setLoading(false);
        });
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [params, revision, retry]);
  function filter(setter, value) {
    setter(value);
    setPage(1);
  }
  async function exportAll() {
    setExporting(true);
    setExportError("");
    try {
      const filterParams = new URLSearchParams(params);
      filterParams.set("pageSize", "500");
      const lines = [
        [
          "链接",
          "域名",
          "关键词",
          "搜索意图",
          "收费工具站判断",
          "判断原因",
          "产品建议",
          "风险",
          "来源",
          "地图更新日期（原始 lastmod）",
          "首次发现时间（北京时间）",
          "记录类型",
        ]
          .map(csvCell)
          .join(","),
      ];
      let exportPage = 1,
        count = 0,
        batch;
      do {
        filterParams.set("page", String(exportPage++));
        batch = await api("links?" + filterParams);
        for (const link of batch.links)
          lines.push(
            [
              link.url,
              link.domain,
              link.keyword,
              link.ai_analysis?.intent,
              link.ai_analysis?.verdict,
              link.ai_analysis?.reason,
              link.ai_analysis?.product,
              link.ai_analysis?.risks,
              link.source_name,
              link.lastmod,
              discoveredAt(link.first_seen),
              link.baseline ? "首次导入" : "后续新增",
            ]
              .map(csvCell)
              .join(","),
          );
        count += batch.links.length;
      } while (batch.links.length && count < batch.total);
      const blobUrl = URL.createObjectURL(
        new Blob(["\ufeff" + lines.join("\r\n")], {
          type: "text/csv;charset=utf-8",
        }),
      );
      const anchor = document.createElement("a");
      anchor.href = blobUrl;
      anchor.download = `站点雷达-历史链接-${day || "全部日期"}.csv`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    } catch (e) {
      setExportError(e.message);
    } finally {
      setExporting(false);
    }
  }
  return (
    <section className="results link-history" aria-label="历史链接列表">
      <div className="section-heading">
        <div>
          <h2>
            历史链接 <span>{result?.total.toLocaleString() ?? "—"}</span>
          </h2>
          <p>包含首次导入和后续新增的全部链接。</p>
        </div>
        <button
          className="secondary"
          disabled={loading || exporting || !result?.total || !!error}
          onClick={exportAll}
        >
          {exporting ? "正在导出全部结果…" : "导出全部筛选结果"}
        </button>
      </div>
      <KeywordAnalysisPanel refresh={setRetry} />
      <div className="history-filters">
        <label>
          来源
          <select
            aria-label="历史链接来源"
            value={source}
            onChange={(e) => filter(setSource, e.target.value)}
          >
            <option value="">全部来源</option>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          日期依据
          <select
            aria-label="历史链接日期依据"
            value={dateField}
            onChange={(e) => filter(setDateField, e.target.value)}
          >
            <option value="lastmod">地图更新日期（lastmod）</option>
            <option value="first_seen">首次发现日期（北京时间）</option>
          </select>
        </label>
        <label>
          筛选日期
          <input
            aria-label="历史链接筛选日期"
            type="date"
            value={day}
            onChange={(e) => filter(setDay, e.target.value)}
          />
        </label>
        <label>
          AI 分析结果
          <select
            aria-label="历史链接 AI 分析结果"
            value={analysis}
            onChange={(e) => filter(setAnalysis, e.target.value)}
          >
            <option value="">全部分析结果</option>
            <option value="适合">适合做收费工具站</option>
            <option value="谨慎">谨慎做收费工具站</option>
            <option value="不适合">不适合做收费工具站</option>
            <option value="done">已分析（全部判断）</option>
            <option value="pending">等待分析</option>
            <option value="running">正在分析</option>
            <option value="error">分析失败</option>
          </select>
        </label>
        <label className="history-search">
          搜索
          <input
            aria-label="搜索历史链接"
            type="search"
            placeholder="搜索链接、域名或来源"
            maxLength={500}
            value={search}
            onChange={(e) => filter(setSearch, e.target.value)}
          />
        </label>
        <button
          className="secondary"
          onClick={() => {
            setSource("");
            setDay("");
            setSearch("");
            setAnalysis("");
            setPage(1);
          }}
        >
          重置筛选
        </button>
      </div>
      <p className="history-explanation">
        日期留空显示全部。地图更新日期来自每条链接的
        lastmod，按地图提供的原始日期筛选；它可能是页面修改日期，不代表网站上线日期。未提供日期的链接也会保留。
      </p>
      {exportError && (
        <p className="alert" role="alert">
          导出失败：{exportError}
        </p>
      )}
      {refreshError && (
        <p className="alert" role="status">
          结果同步暂时失败，当前内容已保留：{refreshError}
        </p>
      )}
      {error ? (
        <div className="empty" role="alert">
          <h3>历史链接加载失败</h3>
          <p>{error}</p>
          <button className="secondary" onClick={() => setRetry((n) => n + 1)}>
            重试
          </button>
        </div>
      ) : loading ? (
        <div className="empty" role="status">
          正在加载历史链接…
        </div>
      ) : (
        <>
          <div className="table-scroll">
            <table>
              <colgroup>
                <col className="history-col-url" />
                <col className="history-col-keyword" />
                <col className="history-col-date" />
                <col className="history-col-analysis" />
                <col />
              </colgroup>
              <thead>
                <tr>
                  <th>链接 / 域名</th>
                  <th>关键词</th>
                  <th>地图更新日期</th>
                  <th>AI 分析 · 搜索意图与收费价值</th>
                  <th>来源 / 首次发现</th>
                </tr>
              </thead>
              <tbody>
                {result?.links.map((link) => (
                  <tr key={link.source_id + link.url}>
                    <td>
                      <a
                        className="history-url"
                        href={link.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {link.url}
                      </a>
                      <small className="history-domain">{link.domain}</small>
                    </td>
                    <td className="keyword-cell">{link.keyword || "—"}</td>
                    <td
                      className="history-date"
                      title={link.lastmod || "地图未提供 lastmod"}
                    >
                      {link.lastmod?.slice(0, 10) || "未提供"}
                    </td>
                    <td className="keyword-analysis-cell">
                      <KeywordAnalysisCell link={link} />
                    </td>
                    <td className="history-metadata">
                      <span>{link.source_name}</span>
                      <small title="首次发现时间（北京时间）">
                        首次发现
                        <br />
                        {discoveredAt(link.first_seen)}
                      </small>
                      <span
                        className={"status " + (link.baseline ? "" : "good")}
                      >
                        {link.baseline ? "首次导入" : "后续新增"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!result?.links.length && (
            <div className="empty">
              <h3>没有符合筛选条件的链接</h3>
              <p>
                {day
                  ? "可清空日期查看全部记录，或切换日期依据。"
                  : "来源检查成功后，首次导入的链接也会显示在这里。"}
              </p>
            </div>
          )}
        </>
      )}
      <div className="table-footer">
        <span aria-live="polite">
          {result
            ? `共 ${result.total.toLocaleString()} 条 · 每页 ${result.pageSize} 条`
            : "历史链接"}
        </span>
        <div className="history-pages">
          <button
            className="secondary"
            disabled={loading || page <= 1}
            onClick={() => setPage((p) => p - 1)}
          >
            上一页
          </button>
          <span>
            第 {page} /{" "}
            {Math.max(
              1,
              Math.ceil((result?.total || 0) / (result?.pageSize || 100)),
            )}{" "}
            页
          </span>
          <button
            className="secondary"
            disabled={
              loading || !result || page * result.pageSize >= result.total
            }
            onClick={() => setPage((p) => p + 1)}
          >
            下一页
          </button>
        </div>
      </div>
    </section>
  );
}
