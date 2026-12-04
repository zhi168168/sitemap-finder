import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
import "./mobile.css";
import "./cloud.css";
import { requestApi as api } from "./api.js";
import LinkHistory from "./LinkHistory.jsx";

function Icon({ name, size = 20, ...props }) {
  const paths = {
    radar: (
      <>
        <circle cx="12" cy="12" r="8" />
        <circle cx="12" cy="12" r="4" />
        <path d="M12 12 20 4" />
      </>
    ),
    grid: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
      </>
    ),
    map: (
      <>
        <path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3Z" />
        <path d="M9 3v15M15 6v15" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    plus: <path d="M12 5v14M5 12h14" />,
    refresh: (
      <>
        <path d="M20 7v5h-5M4 17v-5h5" />
        <path d="M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1" />
      </>
    ),
    arrow: (
      <>
        <path d="M7 17 17 7M7 7h10v10" />
      </>
    ),
    search: (
      <>
        <circle cx="10" cy="10" r="6" />
        <path d="m15 15 5 5" />
      </>
    ),
    download: (
      <>
        <path d="M12 3v12m-4-4 4 4 4-4M4 17v4h16v-4" />
      </>
    ),
    globe: (
      <>
        <circle cx="12" cy="12" r="9" />
        <ellipse cx="12" cy="12" rx="4" ry="9" />
        <path d="M3 12h18" />
      </>
    ),
    close: <path d="m6 6 12 12M18 6 6 18" />,
    check: <path d="m5 12 4 4L19 6" />,
    chevron: <path d="m9 5 7 7-7 7" />,
    pause: (
      <>
        <path d="M8 5v14M16 5v14" />
      </>
    ),
    trash: (
      <>
        <path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {paths[name] || paths.globe}
    </svg>
  );
}
const fmt = (value) =>
  value
    ? new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(new Date(value))
    : "尚未检查";
function App() {
  const [state, setState] = useState(null),
    [tab, setTab] = useState("discover"),
    [historySource, setHistorySource] = useState(""),
    [day, setDay] = useState(""),
    [query, setQuery] = useState(""),
    [source, setSource] = useState(""),
    [mode, setMode] = useState("links"),
    [modal, setModal] = useState(false),
    [notice, setNotice] = useState(""),
    [error, setError] = useState(""),
    [pending, setPending] = useState(false),
    [name, setName] = useState(""),
    [url, setUrl] = useState(""),
    [confirmDelete, setConfirmDelete] = useState(null),
    [password, setPassword] = useState("");
  async function load() {
    try {
      const s = await api("state" + (day ? "?day=" + day : ""));
      setState(s);
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }
  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (!document.hidden) load();
    }, 15000);
    return () => clearInterval(t);
  }, [day]);
  useEffect(() => {
    if (notice) {
      const t = setTimeout(() => setNotice(""), 5000);
      return () => clearTimeout(t);
    }
  }, [notice]);
  async function action(path, method, data, message) {
    setPending(true);
    try {
      await api(path, method, data);
      await load();
      if (message) setNotice(message);
      return true;
    } catch (e) {
      setNotice(e.message);
      return false;
    } finally {
      setPending(false);
    }
  }
  async function add(e) {
    e.preventDefault();
    if (
      await action("sources", "POST", { name, url }, "已添加，正在建立首次基线")
    ) {
      setModal(false);
      setName("");
      setUrl("");
    }
  }
  const sources = state?.sources || [],
    running = !!state?.active.length,
    selectedDay = day || state?.today || "",
    ready = !!state && !state.setupRequired && !state.needsLogin && !error;
  const filtered = (state?.links || []).filter(
    (x) =>
      (!source || x.source_id === source) &&
      (mode !== "domains" || x.is_new_domain) &&
      (!query ||
        `${x.url} ${x.domain} ${x.source_name}`
          .toLowerCase()
          .includes(query.toLowerCase())),
  );
  const rows =
    mode === "domains"
      ? [...new Map(filtered.map((x) => [x.domain, x])).values()]
      : filtered;
  function exportCsv() {
    const escape = (x) =>
      '"' +
      String(x ?? "")
        .replace(/"/g, '""')
        .replace(/^[=+@-]/, "'$&") +
      '"';
    const content =
      "\ufeff" +
      [
        ["链接", "域名", "来源", "发现时间", "地图 lastmod"],
        ...rows.map((x) => [
          x.url,
          x.domain,
          x.source_name,
          fmt(x.first_seen),
          x.lastmod,
        ]),
      ]
        .map((r) => r.map(escape).join(","))
        .join("\r\n");
    const blob = URL.createObjectURL(
      new Blob([content], { type: "text/csv;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = blob;
    a.download = `站点雷达-${selectedDay}.csv`;
    a.click();
    URL.revokeObjectURL(blob);
  }
  return (
    <div className="app">
      <aside className="sidebar">
        <a className="brand" href="/">
          <span className="brand-icon">
            <Icon name="radar" size={26} />
          </span>
          <span>
            站点雷达<small>SITEMAP RADAR</small>
          </span>
        </a>
        <div className="nav-label">工作空间</div>
        <nav>
          {[
            ["discover", "grid", "每日发现"],
            ["links", "globe", "历史链接"],
            ["sources", "map", "站点地图"],
            ["history", "clock", "检查记录"],
          ].map(([key, icon, label]) => (
            <button
              key={key}
              className={tab === key ? "nav active" : "nav"}
              onClick={() => setTab(key)}
            >
              <Icon name={icon} />
              {label}
              {key === "sources" && (
                <span className="nav-count">{sources.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="side-bottom">
          <span className="pulse" /> 服务端自动监测
          <small>每天 08:00 · 北京时间</small>
          <div className="side-note">把发现新网站，变成每天的习惯。</div>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <span>
            工作空间 <Icon name="chevron" size={14} />{" "}
            <strong>
              {
                {
                  discover: "每日发现",
                  links: "历史链接",
                  sources: "站点地图",
                  history: "检查记录",
                }[tab]
              }
            </strong>
          </span>
          <span className="timezone">
            <Icon name="clock" size={15} /> Asia/Shanghai · UTC+8
            {state?.authenticated && (
              <button
                className="secondary"
                onClick={() => action("logout", "POST", {}, "已退出登录")}
              >
                退出登录
              </button>
            )}
          </span>
        </header>
        <main>
          <div className="page-heading">
            <div>
              <h1>
                {
                  {
                    discover: "每天，都有新的发现。",
                    links: "每一条链接，都能回看。",
                    sources: "管理你的发现来源。",
                    history: "每次检查，都有迹可循。",
                  }[tab]
                }
              </h1>
              <p>
                {
                  {
                    discover: "追踪站点地图变化，把新收录的网站留在这里。",
                    links:
                      "查看全部历史链接，按地图更新日期或首次发现日期筛选。",
                    sources: "添加 XML 站点地图，首次检查自动建立历史基线。",
                    history: "查看检查结果、首次基线与失败原因。",
                  }[tab]
                }
              </p>
            </div>
            <button
              className="primary"
              disabled={!ready}
              onClick={() => setModal(true)}
            >
              <Icon name="plus" size={18} /> 添加站点地图
            </button>
          </div>
          {error && (
            <div className="alert" role="alert">
              连接失败：{error}
              <button onClick={load}>重试</button>
            </div>
          )}
          {state?.setupRequired && (
            <section className="setup-panel" role="status">
              <h2>还差一步：完成云端配置</h2>
              <p>
                请在 Vercel 项目的 Settings → Environment Variables
                中配置以下变量，然后重新部署：
              </p>
              <code>{state.missingConfig.join(" · ")}</code>
              <p>
                {state.databaseProvider === "turso"
                  ? "数据库 URL 和令牌从 Turso 控制台获取；"
                  : "在 Vercel 的 Storage 中连接 Neon 数据库，连接串会自动注入（支持 DATABASE_URL、POSTGRES_URL、STORAGE_DATABASE_URL、STORAGE_URL、NEON_DATABASE_URL）；"}
                ADMIN_PASSWORD 是你设置的管理密码，CRON_SECRET
                是你设置的随机任务密钥。密钥只需填在 Vercel 中。
              </p>
              <a
                href="https://github.com/zhi168168/sitemap-finder#vercel-部署"
                target="_blank"
                rel="noreferrer"
              >
                查看部署步骤 <Icon name="arrow" size={14} />
              </a>
            </section>
          )}
          {state?.needsLogin && (
            <section className="setup-panel">
              <h2>登录站点雷达</h2>
              <p>使用 Vercel 中设置的 ADMIN_PASSWORD 管理密码。</p>
              <form
                className="login-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (await action("login", "POST", { password }, "登录成功"))
                    setPassword("");
                }}
              >
                <input
                  aria-label="管理密码"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="输入管理密码"
                />
                <button className="primary" disabled={pending}>
                  {pending ? "正在登录…" : "登录"}
                </button>
              </form>
            </section>
          )}
          <section className="schedule">
            <div className="schedule-icon">
              <Icon name="clock" size={25} />
            </div>
            <div className="schedule-copy">
              <strong>
                {state?.runtime === "vercel"
                  ? "每天早上，自动发现新站。"
                  : "早上 8 点，新站准时见。"}
              </strong>
              <p>
                {!ready
                  ? "连接并完成配置后，将显示自动检查状态。"
                  : state.scheduleEnabled
                    ? state.runtime === "vercel"
                      ? "北京时间 08:00 触发；Vercel Hobby 计划可能在 08:00–08:59 执行。"
                      : "每天北京时间 08:00 自动检查所有已启用的站点地图。"
                    : "自动检查已暂停，你仍可手动检查。"}
              </p>
            </div>
            <div className="next">
              <span>下次自动检查</span>
              <strong>
                {!ready
                  ? "等待连接"
                  : state.scheduleEnabled
                    ? fmt(state.nextCheck)
                    : "已暂停"}
              </strong>
            </div>
            <button
              className={"toggle " + (state?.scheduleEnabled ? "on" : "")}
              role="switch"
              aria-checked={!!state?.scheduleEnabled}
              aria-label="自动检查"
              disabled={pending || !ready}
              onClick={() =>
                action(
                  "schedule",
                  "POST",
                  { enabled: !state.scheduleEnabled },
                  "自动检查设置已保存",
                )
              }
            >
              <span />
            </button>
          </section>
          {tab === "discover" && (
            <>
              <section className="stats">
                <div>
                  <span>
                    当日新增链接 <Icon name="arrow" size={17} />
                  </span>
                  <strong>
                    {state?.stats.links ?? "—"}
                    <small>条新发现</small>
                  </strong>
                </div>
                <div>
                  <span>
                    首次出现的域名 <Icon name="globe" size={17} />
                  </span>
                  <strong>
                    {state?.stats.domains ?? "—"}
                    <small>个新域名</small>
                  </strong>
                </div>
                <div>
                  <span>
                    监测中的地图 <Icon name="map" size={17} />
                  </span>
                  <strong>
                    {sources.filter((s) => s.enabled).length}
                    <small>/ {sources.length} 个来源</small>
                  </strong>
                </div>
              </section>
              <section className="results">
                <div className="section-heading">
                  <div>
                    <h2>
                      发现列表 <span>{rows.length}</span>
                    </h2>
                    <p>按首次发现时间记录，历史基线不计入新增。</p>
                  </div>
                  <button
                    className="secondary"
                    disabled={!rows.length}
                    onClick={exportCsv}
                  >
                    <Icon name="download" size={16} /> 导出 CSV
                  </button>
                </div>
                <div className="filters">
                  <div className="segmented">
                    <button
                      className={mode === "links" ? "selected" : ""}
                      onClick={() => setMode("links")}
                    >
                      新增链接
                    </button>
                    <button
                      className={mode === "domains" ? "selected" : ""}
                      onClick={() => setMode("domains")}
                    >
                      新域名
                    </button>
                  </div>
                  <div className="filter-inputs">
                    <input
                      aria-label="发现日期"
                      type="date"
                      value={selectedDay}
                      onChange={(e) => setDay(e.target.value)}
                      max={state?.today}
                    />
                    <select
                      aria-label="筛选来源"
                      value={source}
                      onChange={(e) => setSource(e.target.value)}
                    >
                      <option value="">全部来源</option>
                      {sources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                    <label className="search">
                      <Icon name="search" size={16} />
                      <input
                        aria-label="搜索发现"
                        placeholder="搜索域名或链接"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                      />
                    </label>
                  </div>
                </div>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>网站 / 链接</th>
                        <th>站点地图来源</th>
                        <th>地图更新日期</th>
                        <th>发现时间 · 北京</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.slice(0, 500).map((x) => (
                        <tr key={x.source_id + x.url}>
                          <td>
                            <div className="site-cell">
                              <span className="site-icon">
                                <Icon name="globe" size={20} />
                              </span>
                              <div>
                                <a
                                  href={x.url}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  {x.domain}
                                </a>
                                <span className="url-text" title={x.url}>
                                  {x.url}
                                </span>
                              </div>
                            </div>
                          </td>
                          <td>{x.source_name}</td>
                          <td
                            className="muted"
                            title={x.lastmod || "地图未提供 lastmod"}
                          >
                            {x.lastmod || "未提供"}
                          </td>
                          <td className="muted">{fmt(x.first_seen)}</td>
                          <td>
                            <a
                              className="open-link"
                              href={x.url}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={"打开 " + x.domain}
                            >
                              <Icon name="arrow" size={18} />
                            </a>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {!rows.length && (
                  <div className="empty">
                    <div className="empty-orbit">
                      <Icon
                        name={sources.length ? "search" : "radar"}
                        size={38}
                      />
                    </div>
                    <h3>
                      {sources.length
                        ? "这一天，还没有新的发现"
                        : "从第一张站点地图开始"}
                    </h3>
                    <p>
                      {sources.length
                        ? "首次检查只建立基线；后续出现的新链接会显示在这里。"
                        : "添加你关注的站点地图，每天早上自动发现新增。"}
                    </p>
                    <button
                      className="secondary"
                      disabled={pending || running || !ready}
                      onClick={() =>
                        sources.length
                          ? action("check", "POST", {}, "检查已开始")
                          : setModal(true)
                      }
                    >
                      <Icon
                        name={sources.length ? "refresh" : "plus"}
                        size={16}
                      />
                      {sources.length ? "立即检查" : "添加站点地图"}
                    </button>
                  </div>
                )}
                <div className="table-footer">
                  <span>
                    {rows.length > 500
                      ? "当前展示前 500 条，导出可获取全部已加载记录"
                      : "共 " + rows.length + " 条记录"}
                    {(state?.stats.links || 0) > (state?.recordLimit || 10000)
                      ? ` · 当日最多加载 ${(state?.recordLimit || 10000).toLocaleString()} 条`
                      : ""}
                  </span>
                  <span>
                    <span className="dot" />{" "}
                    {running ? "正在检查站点地图…" : "每 15 秒同步检查状态"}
                  </span>
                </div>
              </section>
              <div className="hint">
                <Icon name="globe" size={17} />
                <span>
                  “新域名”表示在本工具中首次出现；导航站的详情页请在“新增链接”中查看。
                </span>
              </div>
            </>
          )}
          {tab === "links" && ready && (
            <LinkHistory
              key={historySource}
              initialSource={historySource}
              sources={sources}
              revision={JSON.stringify(
                sources.map((s) => [s.id, s.last_checked, s.total]),
              )}
            />
          )}
          {tab === "sources" && (
            <section className="results">
              <div className="section-heading">
                <div>
                  <h2>
                    站点地图 <span>{sources.length}</span>
                  </h2>
                  <p>支持 sitemap.xml、地图索引和 .xml.gz 压缩地图。</p>
                </div>
                <button
                  className="secondary"
                  disabled={!sources.length || running || pending}
                  onClick={() =>
                    action("check", "POST", {}, "已开始检查启用的站点地图")
                  }
                >
                  <Icon name="refresh" size={16} />{" "}
                  {running ? "检查中…" : "全部检查"}
                </button>
              </div>
              {!sources.length ? (
                <div className="empty">
                  <Icon name="map" size={40} />
                  <h3>还没有添加站点地图</h3>
                  <p>点击右上角按钮，添加第一个监测来源。</p>
                </div>
              ) : (
                <div className="source-list">
                  {sources.map((s) => (
                    <article className="source-row" key={s.id}>
                      <span className="source-symbol">
                        <Icon name="map" size={24} />
                      </span>
                      <div className="source-info">
                        <h3>
                          {s.name}
                          <span
                            className={
                              "status " +
                              (s.last_error ? "bad" : s.enabled ? "good" : "")
                            }
                          >
                            {state.active.includes(s.id)
                              ? "检查中"
                              : s.last_error
                                ? "检查失败"
                                : !s.enabled
                                  ? "已暂停"
                                  : s.initialized
                                    ? "监测中"
                                    : "待建立基线"}
                          </span>
                        </h3>
                        <a href={s.url} target="_blank" rel="noreferrer">
                          {s.url}
                        </a>
                        <p>
                          <button
                            className="history-entry"
                            onClick={() => {
                              setHistorySource(s.id);
                              setTab("links");
                            }}
                          >
                            {s.total.toLocaleString()} 条历史链接 · 查看
                          </button>{" "}
                          {fmt(s.last_checked)}
                          {s.last_error && (
                            <span className="error-text">{s.last_error}</span>
                          )}
                        </p>
                      </div>
                      <div className="source-actions">
                        <button
                          className="secondary"
                          disabled={pending || state.active.includes(s.id)}
                          onClick={() =>
                            action("check", "POST", { id: s.id }, "检查已开始")
                          }
                        >
                          <Icon name="refresh" size={15} /> 检查
                        </button>
                        <button
                          className="icon-button"
                          title={s.enabled ? "暂停监测" : "启用监测"}
                          aria-label={
                            s.enabled ? "暂停 " + s.name : "启用 " + s.name
                          }
                          onClick={() =>
                            action("sources/" + s.id, "PATCH", {
                              enabled: !s.enabled,
                            })
                          }
                        >
                          <Icon
                            name={s.enabled ? "pause" : "check"}
                            size={17}
                          />
                        </button>
                        <button
                          className="icon-button danger"
                          disabled={state.active.includes(s.id)}
                          title="删除"
                          aria-label={"删除 " + s.name}
                          onClick={() => setConfirmDelete(s)}
                        >
                          <Icon name="trash" size={17} />
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}
          {tab === "history" && (
            <section className="results">
              <div className="section-heading">
                <div>
                  <h2>最近检查记录</h2>
                  <p>保留最近 100 次检查，失败时不会更新历史基线。</p>
                </div>
              </div>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>来源 / 时间</th>
                      <th>结果</th>
                      <th>新增链接</th>
                      <th>地图链接数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state?.runs.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <strong>{r.source_name}</strong>
                          <span className="url-text">
                            {fmt(r.started)} ·{" "}
                            {r.kind === "auto" ? "自动检查" : "手动检查"}
                          </span>
                          {r.error && (
                            <span className="error-text">{r.error}</span>
                          )}
                        </td>
                        <td>
                          <span
                            className={
                              "status " +
                              (r.status === "error" ? "bad" : "good")
                            }
                          >
                            {
                              {
                                error: "检查失败",
                                success: "检查完成",
                                baseline: "基线已建立",
                                running: "检查中",
                              }[r.status]
                            }
                          </span>
                        </td>
                        <td>{r.status === "baseline" ? "—" : r.added}</td>
                        <td>{r.total.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!state?.runs.length && (
                <div className="empty">
                  <Icon name="clock" size={38} />
                  <h3>检查记录将在这里显示</h3>
                  <p>添加站点地图后，系统会开始第一次检查。</p>
                </div>
              )}
            </section>
          )}
          <footer>
            站点雷达 <span>发现记录来自实际检查 · 所有时间均为北京时间</span>
          </footer>
        </main>
      </div>
      {notice && (
        <div className="toast" role="status">
          {notice}
          <button aria-label="关闭提示" onClick={() => setNotice("")}>
            <Icon name="close" size={15} />
          </button>
        </div>
      )}
      {modal && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget && !pending) setModal(false);
          }}
        >
          <section
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modal-title"
          >
            <button
              className="modal-close icon-button"
              aria-label="关闭"
              onClick={() => setModal(false)}
            >
              <Icon name="close" />
            </button>
            <span className="source-symbol">
              <Icon name="map" size={26} />
            </span>
            <h2 id="modal-title">添加站点地图</h2>
            <p>添加后立即检查，建立首次历史基线。</p>
            <form onSubmit={add}>
              <label>
                来源名称 <span>选填</span>
                <input
                  autoFocus
                  maxLength={120}
                  placeholder="例如：我关注的工具导航"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                站点地图地址
                <input
                  required
                  type="url"
                  placeholder="https://example.com/sitemap.xml"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </label>
              <div className="form-note">
                首次导入不计入新增。此后每天北京时间 08:00
                自动对比，并保留新增链接和新域名。
              </div>
              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setModal(false)}
                >
                  取消
                </button>
                <button className="primary" disabled={pending}>
                  {pending ? "正在添加…" : "添加并建立基线"}
                  <Icon name="plus" size={17} />
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
      {confirmDelete && (
        <div className="modal-backdrop">
          <section
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-title"
          >
            <h2 id="delete-title">删除“{confirmDelete.name}”？</h2>
            <p>
              将删除此来源及其链接记录。历史域名去重记录保留，重新添加时会建立新基线。
            </p>
            <div className="modal-actions">
              <button
                className="secondary"
                onClick={() => setConfirmDelete(null)}
              >
                取消
              </button>
              <button
                className="primary delete"
                disabled={pending}
                onClick={async () => {
                  if (
                    await action(
                      "sources/" + confirmDelete.id,
                      "DELETE",
                      null,
                      "站点地图已删除",
                    )
                  )
                    setConfirmDelete(null);
                }}
              >
                删除来源
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")).render(<App />);
