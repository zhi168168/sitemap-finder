# 站点雷达

在页面中添加站点地图，服务端每天北京时间 08:00 比较历史记录，展示新增链接和首次出现的域名。支持 XML、sitemap index、gzip、CSV 导出、暂停来源、手动检查和失败日志。页面关闭后任务仍由服务端执行。

## 运行

需要 Node.js 24 LTS 和 pnpm 11.25.0。

```powershell
pnpm install
pnpm build
pnpm start
```

打开 http://127.0.0.1:3080 。开发时分别运行 `pnpm start` 和 `pnpm dev`。

## Vercel 部署

Vercel 版使用 `api/router.js` 提供后端接口，Neon PostgreSQL（也兼容 Turso）保存持久数据，Vercel Cron 触发每日检查。**只部署 Vite 静态页面会导致 `/api/state` 返回 404**，不能使用本地 SQLite 文件或 `setInterval` 代替云端存储和定时任务。

1. 打开 Vercel 项目 → **Storage → Create Database → Neon**，创建或选择已有数据库并连接到当前项目，选择 Production。连接串通常会自动注入环境变量，无需在聊天中提供。
2. 打开 Vercel 项目 → **Settings → Environment Variables**，为 **Production** 确认数据库连接串已存在，并补齐下面两个自定义变量；如需预览环境也可添加到 Preview。不要为名称添加 `VITE_` 前缀，否则密钥可能进入前端。

   | 变量 | 填写内容 |
   | --- | --- |
   | `DATABASE_URL` | Neon 的 PostgreSQL 连接串（通常由集成自动注入，保留原有 SSL 参数） |
   | `ADMIN_PASSWORD` | 自行设置的强管理密码，用来登录页面 |
   | `CRON_SECRET` | 自行生成的至少 32 字符随机字符串，仅用于定时任务鉴权 |

3. 拉取包含 `vercel.json` 和 `api/router.js` 的最新版代码后重新部署。框架选 **Vite**，构建命令 `pnpm build`，输出目录 `dist`；Node.js 24。保持 Fluid compute 开启，使函数可使用配置的 300 秒时限。
4. 打开网页，输入 `ADMIN_PASSWORD`，再在页面添加站点地图。表结构会自动初始化，无需手工建表。
5. 在 Vercel 的 **Cron Jobs** 中确认 `/api/cron` 已启用。表达式 `0 0 * * *` 是 UTC 00:00，即北京时间 08:00。Vercel 会把 `CRON_SECRET` 放入 Authorization 请求头；该任务只在 Production 触发。

兼容集成生成的 `POSTGRES_URL`、`STORAGE_DATABASE_URL`、`STORAGE_URL`、`NEON_DATABASE_URL`，按此顺序在 `DATABASE_URL` 之后选择第一个非空值，无需重复添加连接串。支持 PostgreSQL 连接池地址。若已有 Turso，可继续使用 `TURSO_DATABASE_URL` 与 `TURSO_AUTH_TOKEN`；同时配置两种数据库时优先使用 PostgreSQL。切换数据库不会自动迁移旧记录；Neon 中仅创建和操作 `radar_` 前缀的本工具数据表。

没有配置环境变量时，页面会直接列出缺少的配置。变量更改后需要重新部署才能生效。数据库令牌、密码和定时密钥只保留在服务端，不能填进源码、前端或聊天记录。

Vercel Hobby 的每日 Cron 可能在北京时间 **08:00–08:59** 执行，不能承诺精确到 08:00；对时效有要求时需选择支持精度的计划或使用常驻服务器版。Vercel 不自动重试失败的 Cron；失败后可在页面手动检查。本地版原有的每 15 分钟重试和开机补检只适用于常驻服务。

Vercel 版最多 10 个来源，每个来源最多 20,000 条链接，抓取最多 210 秒，函数总时限 300 秒；大索引请拆分，超时后原基线保留。多个来源同时检查受数据库吞吐与函数总时限约束，过期任务会显示失败并允许重试。每个日期最多加载 1,000 条新增记录，表格展示前 500 条，导出仅包含已加载并筛选后的记录。所有历史记录仍保存在云数据库中。更多来源或较大地图建议使用下面的常驻服务器部署方式。

参考：[Vercel Cron 限制](https://vercel.com/docs/cron-jobs/usage-and-pricing)、[函数时限](https://vercel.com/docs/functions/configuring-functions/duration)、[waitUntil](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)、[Neon Node.js 连接](https://neon.com/docs/guides/node)、[Vercel 数据库连接池](https://vercel.com/docs/functions/connecting-to-databases)。

## 查看历史链接与地图日期

- 左侧 **历史链接** 显示首次导入及后续新增的全部记录；站点地图卡片的历史链接数量也可以点击进入该来源。已有数据库中的基线无需重新导入。
- 支持来源、链接/域名/来源名称搜索，以及日期筛选。日期留空为全部，默认按地图更新日期排序，每页 100 条，可翻页查看全部。
- 日期依据可选择 **地图更新日期（lastmod）** 或 **首次发现日期（北京时间）**。lastmod 按地图原始日期筛选并显示原值，不推断上线日期；未提供 lastmod 的链接显示“未提供”，清空日期可查看。索引中子地图的 lastmod 不会当成每条页面的更新时间。
- 后续成功检查会刷新已有链接的 lastmod，首次发现时间与基线标记保留。没有抓到的历史链接仍保留。此列表保存每条链接最近一次抓取的 lastmod，不是每天地图内容的快照。
- **导出全部筛选结果** 按批次读取全部符合条件的记录，包含地图更新日期和首次发现时间，不受每日发现列表的加载上限限制。

## 关键词与 AI 分析

历史链接新增关键词和 AI 分析两列。关键词按 URL 最后一段提取、解码并将连字符/下划线替换为空格。例如 grinch-snowball-fight-ai-trend → grinch snowball fight ai trend。不是网站标题抓取。

在 Vercel Production 环境变量增加 AI_API_KEY 并重新部署。可选 AI_BASE_URL（默认 http://45.205.27.246:3000/v1）、AI_MODEL（默认 gpt-6.1-sol）、AI_API_STYLE（默认 responses；接口返回 404/405 时自动兼容 chat，也可显式设为 chat）。密钥不进入页面或代码。

- 页面点击“补分析历史关键词”处理已有记录。按关键词去重复用结果，每批最多 10 个关键词，保存搜索意图、适合/谨慎/不适合的判断、原因、产品建议及风险。CSV 同步包含这些字段。
- 成功检查地图后，首次导入和新链接自动入队，新链接优先。分析与地图保存独立，AI 失败不回滚地图。无 Key 时保留关键词并显示配置提示。
- Vercel 单次处理有时间限制，通过带 CRON_SECRET 鉴权的 /api/ai/worker 分批接续（使用 VERCEL_PROJECT_PRODUCTION_URL 或 VERCEL_URL），正常时关闭网页仍会继续。若自调用被部署保护/网络中断阻止，可重新点击补分析，或由下一次每日检查接续；页面有进度和失败重试。队列有租约，重启后可恢复中断项。
- 已有分析不会因地图重复检查而重新调用。接口或格式失败会记录原因、暂停本批，失败项最多自动尝试 3 次，间隔至少 10 分钟；可手动重试。模型更改不会自动清空旧分析。
- 常驻版每 15 秒推进待分析队列。分析只依据关键词语义，不假称核验搜索量、竞争或收入，不构成付费市场验证。

## 检测口径

- 添加后立即抓取，第一次成功只建立基线，不将历史条目计为当天新增。
- 后续按 loc 链接去重；曾出现后又消失的链接再次出现不会重复计数。
- 新域名按所有来源中首次出现的可注册域名统计（含私有后缀），同域名新增页面仍列在“新增链接”中。
- 导航站可能仅提供自身详情页，因此使用“新增链接”查看新收录条目。工具不推断目标网站的建站日期，也不自动解析详情页的外链。
- 日期按北京时间的实际发现日记录；lastmod 仅保留原值，不用作发现日期。
- 失败不覆盖基线；常驻服务器版的自动任务每 15 分钟重试。重启后若已过当天 08:00，会补做当天尚未成功的自动检查；无法还原停机期间每天的真实变化。
- 空的合法地图可以作为基线；索引任一子地图失败时，本次整体失败。常驻服务器版限制为 200 张地图、200,000 条去重链接、每次 5 分钟、单张下载 15 MB / 解压 50 MB，超限不提交部分结果。Vercel 版限制见上节。
- 检查记录页面显示最近 100 次；常驻服务器版每日列表最多加载 10,000 条，表格最多渲染 500 条，CSV 导出当前筛选下已加载的记录。
- 删除来源会移除其链接记录，保留全局域名去重历史。

## 部署到服务器

```powershell
$env:HOST = '0.0.0.0'
$env:PORT = '3080'
$env:ADMIN_PASSWORD = '请替换为自己的强密码'
$env:DATA_DIR = 'D:\sitemap-data'
pnpm start
```

登录用户名 `admin`，密码为设置的 ADMIN_PASSWORD。默认仅监听本机；对外监听必须设置密码。使用反向代理提供 HTTPS，并把数据目录挂载到持久化磁盘。服务必须常驻运行（可交给系统服务 / 进程管理器），定时器每 15 秒核对一次北京时间。只运行一个服务实例，不要使用多副本同时写入数据库。

常驻服务器版无需依赖 Codex 自动化、浏览器常开或第三方定时服务。SQLite 数据在 `data/radar.sqlite`；数据库使用 WAL，备份时停服务并复制整个 data 目录。Vercel 版与常驻版数据独立，没有自动迁移。没有配置真实站点地图时，不会产生虚构的监测数据。

```powershell
pnpm test
```
