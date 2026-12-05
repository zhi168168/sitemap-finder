import React, { useEffect, useRef, useState } from "react";
import { requestApi as api } from "./api.js";

export function KeywordAnalysisCell({ link }) {
  const analysis = link.ai_analysis;
  if (!analysis)
    return (
      <div className="ai-cell ai-waiting">
        {link.analysis_status === "skipped" ? (
          "网址没有可提取的尾缀关键词"
        ) : link.analysis_status === "error" ? (
          <>
            <strong>分析失败</strong>
            <span>{link.analysis_error}</span>
          </>
        ) : link.analysis_status === "running" ? (
          "正在分析…"
        ) : (
          "等待分析"
        )}
      </div>
    );
  return (
    <div className="ai-cell">
      <span
        className={
          "ai-verdict " +
          (analysis.verdict === "适合"
            ? "yes"
            : analysis.verdict === "不适合"
              ? "no"
              : "maybe")
        }
      >
        {analysis.verdict}做收费工具站
      </span>
      <p>
        <strong>搜索意图：</strong>
        {analysis.intent}
      </p>
      <p>
        <strong>判断原因：</strong>
        {analysis.reason}
      </p>
      <details>
        <summary>产品建议与风险</summary>
        <p>
          <strong>产品建议：</strong>
          {analysis.product}
        </p>
        <p>
          <strong>风险：</strong>
          {analysis.risks}
        </p>
        <small>
          {link.analysis_model} · {link.analysis_updated?.slice(0, 10)}
        </small>
      </details>
    </div>
  );
}

export default function KeywordAnalysisPanel({ refresh }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [days, setDays] = useState(30);
  const mounted = useRef(true);
  const progress = useRef(null);
  function applyStatus(value) {
    if (!mounted.current) return;
    setStatus(value);
    if (value.days !== undefined) setDays(value.days);
    const nextProgress = [
      value.done,
      value.running,
      value.error,
      value.pending,
      value.days,
    ].join(":");
    if (progress.current !== nextProgress) refresh((n) => n + 1);
    progress.current = nextProgress;
  }
  useEffect(() => {
    mounted.current = true;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        applyStatus(await api("ai/status"));
      } catch (e) {
        if (mounted.current) setError(e.message);
      } finally {
        loading = false;
      }
    }
    load();
    const timer = setInterval(load, 5000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, []);
  async function analyze(retryFailed = false) {
    setBusy(true);
    setError("");
    setMessage("正在分批分析历史关键词…");
    try {
      let more = true;
      while (more && mounted.current) {
        const value = await api("ai/analyze", "POST", { retryFailed });
        retryFailed = false;
        applyStatus(value);
        refresh((n) => n + 1);
        more =
          !value.blocked &&
          !value.workerBusy &&
          !value.backgroundScheduled &&
          (value.ready > 0 || value.unqueued > 0);
        if (mounted.current)
          setMessage(
            value.blocked
              ? "接口暂时不可用，已保存进度，可稍后重试。"
              : value.workerBusy
                ? "服务端正在处理其他批次，结果每 5 秒在表格内同步。"
                : value.backgroundScheduled
                  ? "已交给服务端继续分析，可以关闭页面。"
                  : more
                    ? "正在继续分析，已保存完成的结果…"
                    : "本批处理完成。结果每 5 秒在表格内同步。",
          );
      }
    } catch (e) {
      if (mounted.current) {
        setError(e.message);
        setMessage("");
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <div className="ai-panel">
      <div>
        <strong>关键词 AI 分析</strong>
        <p>
          基于关键词语义判断搜索意图与付费适配性；相同关键词复用结果，新链接自动入队。
        </p>
        <p>这是产品初筛，未核验实时搜索量和市场收入。</p>
        <p>
          同时最多运行 4 批，每批 10 个关键词。日期优先使用地图
          lastmod，未提供时使用首次发现日期（北京时间）。范围外的链接和已完成结果仍保留。
        </p>
      </div>
      {status && (
        <div className="ai-progress">
          当前范围：已分析 <b>{status.done.toLocaleString()}</b> · 待分析{" "}
          {status.pending.toLocaleString()} · 分析中 {status.running} · 失败{" "}
          {status.error}
          {status.unqueued > 0 &&
            ` · 全历史尚未入队 ${status.unqueued.toLocaleString()} 条链接`}
        </div>
      )}
      {status?.configured === false ? (
        <p className="ai-setup">
          请在 Vercel 配置 <code>AI_API_KEY</code>{" "}
          并重新部署。接口地址和模型已按你提供的值预设。
        </p>
      ) : (
        <div className="ai-actions">
          <label>
            分析时间范围{" "}
            <select
              value={days}
              disabled={!status || busy}
              onChange={async (event) => {
                const value = Number(event.target.value);
                setBusy(true);
                setError("");
                try {
                  applyStatus(
                    await api("ai/settings", "POST", { days: value }),
                  );
                } catch (e) {
                  setError(e.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <option value={7}>近 7 天</option>
              <option value={30}>近一个月（30 天）</option>
              <option value={90}>近 90 天</option>
              <option value={0}>全部历史</option>
            </select>
          </label>
          <button
            className="secondary"
            disabled={!status || busy}
            onClick={() => analyze()}
          >
            {busy ? "正在分析…" : "补分析历史关键词"}
          </button>
          {status?.error > 0 && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() => analyze(true)}
            >
              重试失败项
            </button>
          )}
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {status?.recovering && (
        <p role="status">
          检测到待处理队列空闲，已启动后台恢复，无需重新入队。
        </p>
      )}
      {status?.dispatchError && (
        <p className="ai-error" role="alert">
          {status.dispatchError}
        </p>
      )}
      {(error || status?.lastError) && (
        <p className="ai-error" role="alert">
          {error || status.lastError}
        </p>
      )}
    </div>
  );
}
