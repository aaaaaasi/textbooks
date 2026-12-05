# 中小学电子教材库 · textbooks

> 一个可部署在 **Cloudflare Workers / Pages** 与 **Node.js** 的中小学电子课本站点：检索、预览、下载国家中小学智慧教育平台的全部电子教材，完整支持 2022 年版课程标准修订版 —— 全球边缘极速访问，边下边看。

![Next.js 16](https://img.shields.io/badge/Next.js-16-black) ![React 19](https://img.shields.io/badge/React-19-149eca) ![Tailwind 4](https://img.shields.io/badge/Tailwind-4-38bdf8) ![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20Pages-f38020) ![License](https://img.shields.io/badge/License-MIT-green)

| 首页检索 | 流式预览 |
| --- | --- |
| ![首页](scripts/verify-home.png) | ![预览](scripts/verify-preview.png) |
| **级联筛选** | **深色模式 / 移动端** |
| ![筛选](scripts/verify-filter.png) | ![深色](scripts/verify-dark.png) |

## ✨ 特性

- **Cloudflare Workers + Pages 原生双栖架构**：
  - `src/worker.ts` + `wrangler.jsonc` 支持 **Cloudflare Workers + Static Assets + Cron Triggers**，关联 GitHub 仓库后即可由 Cloudflare Workers Builds 自动构建部署
  - `functions/api/[[route]].ts` + `functions/preview/[id].ts` 原生支持 **Cloudflare Pages + Pages Functions** Git 自动部署
  - 保留 Node.js `standalone` 部署路径，所有 API 共用 `src/lib/edge/` 纯 Web Fetch 边缘引擎
  - 全量预置封面（2,596 张）与静态资源默认直接打包进 Cloudflare Static Assets（通过 `/covers/index.json` 零 Worker 配额消耗直出），新增或未打包封面自动走 Edge Cache → 可选 R2 → 上游三镜像 → 课本纸排版 SVG 占位
- **全量归一化目录**：3,565 条资源（已同步至上游 2026-11-27 最新版本 —— 学生教材 2,584、教师用书 305、课件与教学指南 353、专题课 323，含 2022 课标修订版 1,817），自动补全上游缺失的「下册」与高中「必修/选择性必修」册次，支持自然课程序列排序
- **智能多路检索引擎**（`src/lib/search.ts` + `src/lib/pinyin.ts`）：
  - 无空格中文复合词切分（`九年级物理`、`人教版八上数学`、`外研版七下英语`）
  - 口语别名归一（`初三→九年级`、`八上→八年级+上册`、`道法→道德与法治`、`部编版→统编版`、`选必1→选择性必修第一册`、`高一→高中必修`）
  - 100% 词库汉字覆盖的全拼、隔音符/空格分音节拼音与首字母检索（`wuli`、`wu'li`、`wu li`、`jiu'nian'ji wu'li`、`jnjwl`、`rjb`），音节边界精确匹配杜绝误命中
  - 中英跨语言检索（`Grade 9 Physics`、`Senior High Math`、`Compulsory 1`）
  - 同音错别字与英文拼写纠错（`物里→物理`、`北师大板→北师大版`、`phisics→physics`）+ 放宽匹配防零结果死胡同
  - 搜索结果关键词安全高亮、快捷热词胶囊、URL 参数实时同步（可分享/收藏）、全局 `/` 与 `⌘K / Ctrl+K` 快捷键
- **全功能双轨阅读器**（`src/components/textbooks/preview-client.tsx`）：
  - 自动检测移动端与浏览器 PDF 能力，窄屏/手机端默认启用 pdf.js 流式阅读器（512KB Range 分块减少往返，避免移动端 iframe 空白或强弹下载）
  - 支持 PDF 内置书签与官方 `ebook_mapping + tree` 章节目录双路解析（无内置书签的教材同样可一键跳章）、下一页静默预热、页码记忆（`localStorage`）、草稿式页码输入、90° 旋转、自适应宽度、全屏模式与配套听力边看边听
  - 教师用书/课件/专题课自动切换逐页图文阅读（`r1 → r2 → /api/proxy` 三级镜像降级）
- **一键直下 + 多本并发分块下载**（`src/lib/download-client.ts` + `src/components/textbooks/download-tray.tsx`）：
  - 点击任意下载按钮直接后台分块拉取并自动保存到浏览器默认下载目录，**不再弹出阻塞式的「选择保存位置」对话框**
  - 全局公平轮转并发调度器（全局 6 路、单本最多 4 路 × 4MB Range 分块），**支持同时下载多本教材**且卡片/弹窗按钮实时显示下载进度，支持一键取消全部、重试失败与秒级再次保存
- **全链路分级强缓存 + 镜像健康加速**：
  - **老版非修订教材（`!revised`）** 启用超长不可变缓存（PDF 30 天浏览器 / 1 年边缘 `immutable`；详情 7 天浏览器 / 30 天边缘 / 30 天 KV）
  - **2022 课标修订版** 启用长效 SWR 缓存（PDF 7 天浏览器 / 30 天边缘 SWR；详情 1 小时浏览器 / 24 小时边缘 SWR / 7 天 KV）
  - 静态资源、封面、音频、幻灯片与排版 SVG 占位图全链路强缓存，支持 Cloudflare Range 206 Edge Cache 兼容持久化与 Early Hints 预加载
  - 同步 [tchMaterial-parser](https://github.com/happycola233/tchMaterial-parser) v4.2–v4.4 核心优化：播放器优先级音频选择（`href → href-clip → href-ogg → source`，杜绝含逗号源文件名 400 与重复曲目）、可选 `SMARTEDU_AUTH_JSON` 实时 HMAC-SHA256 `X-ND-AUTH` 签名、`special_edu` 详情回退、`r1/r2/r3` 镜像健康度动态排序与悬停预热
- **边缘定时自动更新**：Node.js 端内置 `src/lib/scheduler.ts`（启动 30s 首次检查 + 每日 ETag 探测），Cloudflare Workers 端默认开启每日 Cron Triggers（`0 3 * * *`，UTC 03:00）轻量探测 `data_version.json` ETag 变更并热更新到 `CATALOG_KV`
- **中英双语 + 课本纸明暗主题**：全站 UI 一键切换中文/English 与浅色/深色/跟随系统主题

## ☁️ Cloudflare 自动部署（推荐，零扣费架构）

环境要求：Node.js ≥ 22（或 Bun ≥ 1.1），Wrangler ≥ 4.102.0（已内置于 `devDependencies`）。

本仓库原生支持以下 **三种** Cloudflare GitHub 自动部署形态，按需任选其一：

### 方式一：Cloudflare Workers Builds 一体化（最简推荐，含每日 Cron 自动更新）

只需建 **1 个**项目，同时承载静态前端（免费无限流量）+ 边缘 API + 每日定时目录更新：
路径：Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository**

| 配置项 | 填写值 | 说明 |
| --- | --- | --- |
| **项目/Worker 名称** | `textbooks` | 与 `wrangler.jsonc` 中的 `"name": "textbooks"` 一致 |
| **构建命令 (Build command)** | **留空** | `wrangler.jsonc` 已内置 `build.command = "node scripts/build-cf.mjs"`，留空避免构建两遍 |
| **部署命令 (Deploy command)** | `npx wrangler deploy` | 默认值；自动构建并上传 Worker + 2,808 静态资产 + 每日 Cron |
| **根目录（高级）路径** | `/`（或留空） | 仓库根目录 |

### 方式二：Cloudflare Pages 前端 + Cloudflare Workers 后端（前后端分离，双优势兼得）

静态前端与 2,596 张封面由 **Pages** 免费无限流量承载，动态 API 与每日 Cron 定时更新由独立轻量 **Workers 后端**（`wrangler.api.jsonc`，跳过 Next.js 构建，数秒部署）承载：

**① 先部署后端 Worker**（Dashboard → **Workers & Pages** → **Create** → **Import a repository**）：

| 配置项 | 填写值 | 说明 |
| --- | --- | --- |
| **项目/Worker 名称** | `textbooks-api` | 与 `wrangler.api.jsonc` 中的 `"name": "textbooks-api"` 一致 |
| **构建命令 (Build command)** | **留空** | `wrangler.api.jsonc` 内置 `--api-only` 仅打包 1 个 `catalog.json` |
| **部署命令 (Deploy command)** | `npx wrangler deploy -c wrangler.api.jsonc` | 仅部署纯后端 API + 每日 Cron（`0 3 * * *`） |
| **根目录（高级）路径** | `/`（或留空） | 仓库根目录 |

**② 再部署前端 Pages**（Dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**）：

| 配置项 | 填写值 | 说明 |
| --- | --- | --- |
| **框架预设 (Framework preset)** | `None`（无） | **切勿选择 Next.js**，本项目使用自定义静态导出脚本 |
| **构建命令 (Build command)** | `npm run cf:build` | 静态导出前端 + 打包全量 2,596 张封面 |
| **构建输出目录 (Build output directory)** | `.cf-dist/assets` | 静态资产目录（设置下方环境变量后自动屏蔽 Pages `/api/*` 函数） |
| **根目录（高级）路径** | `/`（或留空） | 仓库根目录 |
| **环境变量（关键）** | `NEXT_PUBLIC_API_BASE` = `https://你的后端域名` | 填入步骤 ① 获得的 `https://textbooks-api.xxx.workers.dev` 或自定义 API 域名（若绑定同域 Worker Route `yourdomain.com/api/*` 则留空即可） |

### 方式三：纯 Cloudflare Pages（Pages + Pages Functions）

同上方式二步骤 ②，**不设置** `NEXT_PUBLIC_API_BASE` 环境变量即可直接由仓库根目录 `functions/` 处理 `/api/*`（注：Pages 不支持 Cron Triggers，如需每日自动更新请选择方式一或方式二）。

### 可选免费绑定与密钥（零绑定也可直接运行，永不扣费）

> ⚠️ **为什么不推荐开启 R2？** Cloudflare R2 虽有 10 GB/月免费额度，但**必须绑卡且无硬上限，超额会自动按量扣费**。本项目已将全链路缓存全面升级为 **100% 免费、绝不扣费** 的 **Cloudflare Edge Cache API（`caches.default`）+ Cloudflare 全球/分层 CDN 缓存（`cf.cacheEverything`）+ Static Assets**，**完全不需要开启 R2**！

- **`CATALOG_KV`（可选，Workers Free 计划硬上限永不扣费）**：超过免费日配额（10 万次读 / 1,000 次写 / 1 GB）只会暂停写入并于次日重置、**绝不自动扣费**，且代码自动回退 Static Assets + Edge Cache。仅用于持久化每日 Cron 热更新后的全量目录。
- **免费提速建议**：给站点绑定任意一个**自定义域名**（接入 Cloudflare Free DNS 即可），并开启控制台 **Caching → Tiered Cache → Smart Tiered Cache Topology（免费）**，即可同时激活 `caches.default` 边缘缓存（单对象最高 512 MB）与跨机房分层 CDN 缓存。
- `ADMIN_TOKEN`（可选 Secret）：启用 `POST /api/admin/sync`（`Authorization: Bearer <ADMIN_TOKEN>`）手动触发目录同步。
- `SMARTEDU_AUTH_JSON`（可选 Secret）：粘贴含 `access_token`、`mac_key`、`diff` 的 JSON，为私有 CDN 启用官网同款 HMAC-SHA256 `X-ND-AUTH` 签名。

### 本地 CLI 调试与手动部署

```bash
bun install                 # 或 npm install
npm run cf:dev              # 本地边缘模拟调试（wrangler dev）
npm run cf:deploy           # 手动一体化部署到 Cloudflare Workers
npm run cf:api:deploy       # 手动部署纯后端 Workers（wrangler.api.jsonc）
npm run cf:pages:deploy     # 手动部署到 Cloudflare Pages
```

## ⚡ 零扣费分级缓存策略（无需 R2）

| 资源类型 | 浏览器缓存 (`max-age`) | Cloudflare 免费边缘/CDN 缓存 | 持久化 / 零扣费说明 |
| --- | --- | --- | --- |
| **老版非修订教材 PDF** (`!revised`) | 30 天 (`immutable`) | 1 年 (`immutable`) + `caches.default`（Range 分片 ≤8MB / 整本 ≤64MB） | 100% 免费 Edge Cache + CDN Tiered Cache |
| **2022 课标修订版 PDF** (`revised`) | 7 天 | 30 天 (`stale-while-revalidate`) + `caches.default` | 100% 免费 Edge Cache + CDN Tiered Cache |
| **老版非修订教材详情 & PDF 解析** | 7 天 | 30 天（`caches.default` + 可选免费 KV） | 100% 免费 Edge Cache（KV 可选且硬上限不扣费） |
| **2022 课标修订版详情 & PDF 解析** | 1 小时 | 24 小时 SWR（`caches.default` + 可选免费 KV） | 100% 免费 Edge Cache |
| **预置封面 & 回源封面** (`/covers/*`, `/api/cover/:id`) | 1 年 (`immutable`) | 1 年 (`immutable`) + `caches.default` | 2,596 张封面直出 Static Assets（免费无限流量） |
| **配套音频 & 课件幻灯片** (`/api/proxy`) | 30 天 (`immutable`) | 1 年 (`immutable`) + `caches.default`（含 `dl=1` 与 Range 拖拽） | 100% 免费 Edge Cache + CDN 缓存 |
| **目录与搜索结果** (`/api/catalog`, `/api/search`) | 5–10 分钟 (`ETag` 304) | 1 小时 SWR + `caches.default` | Static Assets + 可选免费 KV 热更新 |

## 🚀 Node.js 本地开发与自托管

```bash
bun install
bun run dev          # 开发模式 → http://localhost:3000

# 生产构建（Node standalone）
bun run build
bun run start        # 等价于 NODE_ENV=production node .next/standalone/server.js

# 运行单元测试与代码检查
npm test
npm run lint
```

手动更新本地 `data/catalog.json`：

```bash
bun run update-catalog
```

## 🔌 API 一览

| 路由 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查（运行环境、目录条目数与来源、KV/R2/Assets 绑定状态） |
| `GET /api/catalog` | 全量归一化目录（支持 `ETag` / `If-None-Match` 304 协商缓存与 Edge Cache） |
| `GET /api/search?q=&stage=&type=&subject=&grade=&volume=&version=&revised=&limit=&offset=` | 开放边缘智能检索 API（支持拼音、隔音符、别名、英文、纠错与分页） |
| `GET /api/book/[id]` | 教材详情、封面、幻灯片元数据、官方章节目录与配套音频（并行拉取 + 分级缓存） |
| `GET / HEAD /api/download/[id]?inline=1` | PDF 代理预览与分块下载（支持 `HEAD`、`Range 206`、416、Edge Range Cache、R2 与三镜像健康排序故障转移） |
| `GET / HEAD /api/cover/[id]` | 多级缓存封面（Static Assets → Edge Cache → R2 → 本地盘 → 上游三镜像 → 排版 SVG 占位） |
| `GET / HEAD /api/proxy?url=` | 白名单 CDN 代理（仅限 `*.ykt.cbern.com.cn`，支持音频 Range 拖拽播放与强缓存下载） |
| `POST /api/admin/sync` | 需 `Bearer ADMIN_TOKEN` 鉴权的手动目录同步接口 |

## 📁 项目结构

```
src/worker.ts               Cloudflare Workers 统一入口（fetch + 每日 Cron scheduled）
functions/                  Cloudflare Pages Functions 入口（/api/* 与 /preview/:id 静态壳回退）
wrangler.jsonc              Cloudflare Workers + Static Assets + Cron Triggers 配置
scripts/build-cf.mjs        Cloudflare 静态导出与边缘资产打包脚本（默认全量打包预置封面）
src/lib/edge/               纯 Web Fetch 跨平台边缘核心（router / routes / cache / catalog-provider / catalog-sync / cover-svg）
src/lib/search.ts           多路智能教材检索引擎（复合词切分、别名、隔音符拼音、纠错、相关性排序）
src/lib/pinyin.ts           零依赖教材词库全覆盖汉字拼音表（支持多音字短语与音节边界校验）
src/lib/catalog-normalize.ts 目录册次/学段归一化与自然排序
src/lib/download-client.ts  全局公平调度多本并发 Range 分块下载 + 一键直存引擎
src/lib/static-covers.ts    Static Assets 静态封面索引加载器（零 Worker 配额消耗直出）
src/components/textbooks/   全功能预览器（含官方章节目录）、详情弹窗、并发下载托盘、语言与主题切换组件
data/                       catalog.json 全量目录 + covers/ 预置封面缓存
public/cmaps/               pdf.js 中文 CMap（168 个 bcmap，中文教材渲染必需）
tests/                      目录归一化、拼音覆盖率、隔音符检索与 Cloudflare Workers/Pages 运行时测试
```

## 🙌 致谢与迭代署名

- **上游灵感与接口研究**：[happycola233/tchMaterial-parser](https://github.com/happycola233/tchMaterial-parser)（本项目同步采纳了其 v4.2–v4.4 音频播放优先级、官方章节目录树与可选 HMAC-SHA256 `X-ND-AUTH` 签名等核心实践）
- **版本演进与工程署名**：
  - 初版中小学电子教材站点、教师用书/图文课件/中英双语架构与目录工具：Super Z & 仓库维护者 [aaaaaasi](https://github.com/aaaaaasi)
  - Cloudflare 边缘架构与智能搜索初始补丁：Gemini 4 Carbon
  - Cloudflare Workers/Pages 生产级双栖落地、隔音符拼音检索引擎修复、一键直下与公平并发调度器重构、老版不可变分级缓存体系、`tchMaterial-parser` v4.2–v4.4 深度同步、线上实测验证与文档完善：**Antigravity**

## ⚠️ 数据来源与版权声明

- 教材目录、封面、PDF 均来自**国家中小学智慧教育平台**（basic.smartedu.cn）公开接口；本仓库不存储、不分发任何教材 PDF
- 教材版权归原作者与各出版单位所有，本项目仅供个人学习与教学研究使用，**请勿用于商业用途**
- 上游接口路径或鉴权策略变动可能导致功能失效，届时可关注 [tchMaterial-parser](https://github.com/happycola233/tchMaterial-parser) 的最新适配

## 📄 License

[MIT](LICENSE)
