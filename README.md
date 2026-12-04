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

Vercel 版使用 `api/router.js` 提供后端接口，Turso 保存持久数据，Vercel Cron 触发每日检查。**只部署 Vite 静态页面会导致 `/api/state` 返回 404**，不能使用本地 SQLite 文件或 `setInterval` 代替云端存储和定时任务。

1. 在 [Turso](https://turso.tech/) 创建数据库，从控制台获取数据库 URL 和数据库访问令牌。也可用 Turso CLI 的 `turso db show 数据库名 --url` 和 `turso db tokens create 数据库名` 获取。
2. 打开 Vercel 项目 → **Settings → Environment Variables**，为 **Production** 添加下面四个变量；如需预览环境也可添加到 Preview。不要为名称添加 `VITE_` 前缀，否则密钥可能进入前端。

   | 变量 | 填写内容 |
   | --- | --- |
   | `TURSO_DATABASE_URL` | Turso 提供的 `libsql://...` 数据库地址 |
   | `TURSO_AUTH_TOKEN` | 该数据库的访问令牌 |
   | `ADMIN_PASSWORD` | 自行设置的强管理密码，用来登录页面 |
   | `CRON_SECRET` | 自行生成的至少 16 字符随机字符串，仅用于定时任务鉴权 |

3. 拉取包含 `vercel.json` 和 `api/router.js` 的最新版代码后重新部署。框架选 **Vite**，构建命令 `pnpm build`，输出目录 `dist`；Node.js 24。保持 Fluid compute 开启，使函数可使用配置的 300 秒时限。
4. 打开网页，输入 `ADMIN_PASSWORD`，再在页面添加站点地图。表结构会自动初始化，无需手工建表。
5. 在 Vercel 的 **Cron Jobs** 中确认 `/api/cron` 已启用。表达式 `0 0 * * *` 是 UTC 00:00，即北京时间 08:00。Vercel 会把 `CRON_SECRET` 放入 Authorization 请求头；该任务只在 Production 触发。

没有配置环境变量时，页面会直接列出缺少的配置。变量更改后需要重新部署才能生效。数据库令牌、密码和定时密钥只保留在服务端，不能填进源码、前端或聊天记录。

Vercel Hobby 的每日 Cron 可能在北京时间 **08:00–08:59** 执行，不能承诺精确到 08:00；对时效有要求时需选择支持精度的计划或使用常驻服务器版。Vercel 不自动重试失败的 Cron；失败后可在页面手动检查。本地版原有的每 15 分钟重试和开机补检只适用于常驻服务。

Vercel 版最多 10 个来源，每个来源最多 20,000 条链接，抓取最多 210 秒，函数总时限 300 秒；大索引请拆分，超时后原基线保留。多个来源同时检查受数据库吞吐与函数总时限约束，过期任务会显示失败并允许重试。每个日期最多加载 1,000 条新增记录，表格展示前 500 条，导出仅包含已加载并筛选后的记录。所有历史记录仍保存在云数据库中。更多来源或较大地图建议使用下面的常驻服务器部署方式。

参考：[Vercel Cron 限制](https://vercel.com/docs/cron-jobs/usage-and-pricing)、[函数时限](https://vercel.com/docs/functions/configuring-functions/duration)、[waitUntil](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)、[Turso TypeScript SDK](https://docs.turso.tech/sdk/ts/reference)。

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
