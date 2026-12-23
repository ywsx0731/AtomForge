# AtomForge — 智能体驱动的应用生成平台（Atoms Demo）

> 一句话描述你的想法 → 智能体规划并生成可运行的单文件 Web 应用 → 实时预览 → 多轮迭代 → 一键发布分享。

这是针对 Atoms（https://atoms.dev/ ）笔试题完成的 Demo：一个可运行的网页应用，通过智能体驱动的方式完成应用生成，并以可视化网页形式展示与分享。

**在线访问**：https://atomforge-one.vercel.app · **源码**：（GitHub 链接，待填写）

---

## 功能总览

| 能力 | 说明 |
| --- | --- |
| 仪表盘 | 首页大输入框 + 示例快捷入口 + 项目卡片列表（仿 atoms.dev dashboard） |
| 智能体生成 | 对话式驱动：智能体先输出实现计划，再流式生成完整应用代码，生成期间以四步时间线（理解需求 → 制定方案 → 编写代码 → 保存版本）展示进度，推理模型附"已思考 N 字"实时反馈；完成后步骤记录（"已处理 4 步"，含行数与版本号）随消息永久保留 |
| 实时预览 | 生成的应用在沙箱 iframe 中直接运行，真实可交互（非静态展示） |
| 代码编辑 | 代码页签内虚拟文件树（index.html / css/ / js/）+ 行号编辑器：可直接修改任意文件，保存即产生新版本；Tab 缩进、Ctrl/Cmd+S 保存、未保存改动在预览页签提示 |
| 应用文档 | 每次生成智能体同步产出 `.wiki.md` 项目文档（功能简介 / 使用说明 / 技术要点），在工作台文件树只读展示，分享页有"📄 项目文档"入口，任何人可读 |
| 项目元数据 | 文件树内置 `.atomforge/` 目录（ATOMS.md / PROGRESS.md / ARCHITECTURE.md，参考 atoms.dev 的 `.atoms/`）：项目上下文、需求与版本进度、架构说明，从对话与版本数据派生，随对话自动更新，零额外生成成本 |
| 多轮迭代 | 继续对话即可修改应用（如"加深色背景"），智能体基于当前版本输出新版 |
| 版本管理 | 每次生成或手动保存自动存为一个版本，可查看任意历史版本、一键回滚 |
| 一键发布 | 生成公开分享链接（`/p/<slug>`）：atoms.dev 风格的查看器——预览 / 代码 / 文档三个页签、版本切换、全屏运行；访客可「创作同款」一键复制为自己的项目继续迭代（无需登录） |
| 数据持久化 | SQLite（libSQL），项目 / 消息 / 应用版本全部落库 |

## 技术栈与关键取舍

- **Next.js 16（App Router）全栈**：前后端一体，一条命令跑起来，部署简单 —— 1 天工期内把时间花在体验而非工程搭建上。
- **单文件 HTML 作为生成产物**：智能体输出自包含 HTML（内联 CSS/JS，允许 Tailwind CDN）。这是本次最关键的取舍：无需构建/打包/沙箱容器，iframe `srcdoc` 即可安全预览（`sandbox="allow-scripts"`），多轮修改时整文件重新生成，避免了 diff-patch 的复杂度与不稳定。
- **流式输出协议**：`/api/chat` 返回 SSE，内容为"计划文本 + 单个 ```html 代码块"。服务端与客户端共用同一个增量解析器（`lib/parse.ts`），保证落库内容与前端展示一致；落库时拆分为"计划消息 + 应用版本"两条记录。
- **Drizzle ORM + libSQL**：本地用 SQLite 文件，生产可无改动切换 Turso（同一套驱动），持久化方案不绑定部署环境。
- **LLM 接入**：OpenAI 兼容接口（`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`），DeepSeek / GLM / OpenRouter / OpenAI 均可，未配置时给出明确错误提示。兼容推理模型：`reasoning_content` 思考内容不参与解析，前端实时展示"深度思考中…（已思考 N 字）"进度，并带 120s 空闲看门狗与思考长度上限，避免请求永久挂起。
- **无注册体系**：按题目要求不做登录，单用户视角。

## 快速开始

```bash
pnpm install

# 1. 配置 LLM（OpenAI 兼容接口）
cp .env.example .env
# 编辑 .env，填入 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL

# 2. 初始化数据库
pnpm drizzle-kit push

# 3. 启动
pnpm dev
# 打开 http://localhost:3000
```

> 没配 LLM Key 也能体验 UI：`node scripts/seed-test.mjs` 会写入一个含两个版本的示例项目（番茄钟），可查看预览 / 版本切换 / 回滚 / 发布全流程。

## 使用流程

1. 首页输入想法（或点示例），自动进入项目工作台
2. 智能体流式输出：对话区以四步时间线展示进度（理解需求 → 制定方案 → 编写代码 → 保存版本），代码页签可实时看到代码生成过程
3. 在预览中直接使用生成的应用；继续对话迭代修改
4. 切到代码页签：文件树查看 index.html / css / js，可直接编辑并保存为新版本
5. 通过版本号切换历史版本，可一键回滚
6. 点击"发布"获得公开链接，分享给任何人

## 项目结构

```
app/
  page.tsx                     # 仪表盘（创建入口 + 项目列表）
  project/[id]/page.tsx        # 工作台
  p/[slug]/route.ts            # 公开分享页（查看器：预览/代码/文档页签 + 版本切换 + 创作同款）
  p/[slug]/raw/route.ts        # 纯应用页（查看器「全屏运行」打开的原始应用）
  p/[slug]/wiki/route.ts       # 公开的项目文档页（渲染 .wiki.md）
  api/p/[slug]/fork/           # 创作同款（复制项目/消息/版本，进入工作台继续迭代）
  api/projects/                # 项目 CRUD
  api/chat/route.ts            # 核心流式生成（SSE）
  api/projects/[id]/rollback/  # 版本回滚
  api/projects/[id]/publish/   # 一键发布
  api/projects/[id]/files/     # 保存手动编辑（文件列表重组为新版本）
components/workspace.tsx       # 工作台 UI（对话 + 步骤时间线 + 预览/代码 + 版本管理）
components/code-panel.tsx      # 代码页签（虚拟文件树 + 轻量编辑器）
db/                            # Drizzle schema 与客户端
lib/
  llm.ts                       # LLM 接入 + 智能体 System Prompt
  parse.ts                     # 流式内容增量解析（计划/代码分离）
  files.ts                     # 单文件 HTML ↔ 虚拟文件树 拆分/重组
  meta.ts                      # .atomforge/ 项目元数据派生（ATOMS/PROGRESS/ARCHITECTURE）
  share.ts                     # 公开分享页查看器模板（自包含 HTML，版本切换纯前端）
  markdown.ts                  # 极简 Markdown 渲染（.wiki.md 文档页共用）
```

## 完成度

**已实现**
- 完整主流程：创建 → 生成 → 预览 → 迭代 → 发布（真实交互 + 持久化）
- 生成步骤时间线：四步进度（理解需求 / 制定方案 / 编写代码 / 保存版本）+ 推理模型思考字数反馈（延展能力）
- 代码编辑与文件管理：虚拟文件树（index.html / css / js 自动拆分，单文件架构不变）+ 行号编辑器，保存为新版本（延展能力）
- 智能体生成的 `.wiki.md` 应用文档：随版本落库，文件树只读展示，分享页提供公开文档页（参考 atoms.dev 的 `.wiki.md` 设计）
- 版本管理与回滚（延展能力）
- 一键发布公开分享链接（延展能力）：查看器式分享页（预览 / 代码 / 文档、版本切换、全屏运行）+「创作同款」免登录复制项目继续迭代（参考 atoms.dev share page）
- 项目删除（卡片上两步确认删除，级联清理消息与版本）
- 流式"智能体写代码"体验、沙箱安全预览、深色 UI

**未实现（时间取舍）**
- 模板 / "创作同款"社区画廊
- 生成失败自动重试与局部 diff 修补（当前整文件重生成）
- 应用元信息编辑
- 多文件工程生成与构建（文件树为展示/编辑层的虚拟拆分，产物仍是单 HTML）

## 如果继续投入（优先级从高到低）

1. **生成质量**：引入 HTML 结构校验与自动重试；对修改类请求改用"局部替换 patch"降低 token 消耗与回归风险
2. **模板与画廊**：预置模板 + "创作同款"复制为项目（贴合 atoms.dev 首页心智，成本低）
3. **多文件工程**：生成 React/Vite 工程，引入 WebContainer 或服务端构建 + 静态托管预览
4. **协作与账号**：登录、项目分享协作、发布应用的自定义域名
5. **可观测性**：生成耗时 / token 消耗统计，失败率监控

## 部署

支持任意 Node 运行环境：

- **Vercel + Turso（推荐）**：`LIBSQL_URL` 指向 Turso 远程库，配置 `LLM_*` 环境变量即可
- **VPS / Docker**：`LIBSQL_URL=file:/data/app.db`（注意挂载持久卷），`pnpm build && pnpm start`
