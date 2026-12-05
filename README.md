# DeepSeek Chat · Cloudflare Worker

基于上游 [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo) 前端改造的聊天站点：
**单个 Cloudflare Worker + 静态资源**（不用 Pages Functions），站点统一托管供应商密钥，保留管理台、多供应商、云端同步、分享、文件解析与语音。

## 特性

- **上游 demo UI**：多会话、分支切换、流式回复、深度思考、联网搜索与引用来源、Markdown/代码高亮/KaTeX/Mermaid、移动端录音频谱、中英切换、ZIP 导入导出。
- **托管密钥**：浏览器只与同源 Worker 通信，DeepSeek Key 永不落到前端。
- **多供应商**：DeepSeek 官方（Anthropic 兼容）、任意 OpenAI 兼容接口、Command Code（`/alpha/generate` 信封）。
- **能力优先级**：无论聊天模型是谁，**联网与语音都优先使用 DeepSeek 官方能力**；未配置时给出明确可操作错误，不静默降级。
- **管理台** `/admin`：分组增删改、模型同步、能力状态卡、兜底搜索开关；Key 只显示掩码。
- **云端同步与分享**：KV 分片存储，分享链接公开只读、30 天过期。
- **文件解析**：Worker 内解析 PDF/DOCX/文本/图片，内联进各供应商请求，不依赖官方 Files API。

## 架构

```text
Browser（上游 demo 构建出的静态资源）
  ├─ /api/*            → Worker
  │   ├─ /api/meta          站点状态与能力
  │   ├─ /api/models        启用模型列表
  │   ├─ /api/chat          聊天 SSE（Anthropic 兼容事件）
  │   ├─ /api/files         文件上传解析
  │   ├─ /api/speech/*      ASR / TTS（强制 DeepSeek 优先）
  │   ├─ /api/conversations 云同步（x-client-id）
  │   ├─ /api/share         分享（TTL）
  │   └─ /api/admin/*       管理台（x-admin-password）
  ├─ /anthropic/v1/*   → Files / Messages 兼容端点（前端直接使用）
  ├─ /v1/tools/*       → ASR / TTS
  └─ 其余              → ASSETS 静态资源（SPA 回退）
```

## 目录

```text
app/                 上游 demo 前端源码（保持上游结构，最小改动）
  public/            管理台 admin.html / admin.js、分享页 share.html
  src/services/site.ts        站点能力与模型状态
  src/services/api/client.ts  Anthropic 兼容请求（同源、无密钥）
worker/
  src/index.ts       入口：路由 / Worker 与 assets 分流
  src/routes/        chat / files / speech / sync / admin
  src/providers/     deepseek / openai / commandcode
  src/capabilities/  search（DeepSeek 优先路由）
  src/store/         KV 配置
  src/lib/           anthropic SSE、消息翻译、http、files
  src/lib/reusable/  从旧后端移植的 providers / search / extract / commandcode
upstream/chat-demo/  上游基线（对照升级用）
```

## 快速开始

需要 Node.js 22+、pnpm。

```bash
pnpm install          # 根依赖（wrangler 等）
pnpm --dir app install
pnpm build            # 构建前端到 app/dist
```

本地联调（两个终端/一条命令）：

```bash
# 方式一：同时起前端 dev server 与 wrangler dev
pnpm dev

# 方式二：分别启动
pnpm --dir app dev            # http://localhost:8090，接口代理到 8787
npx wrangler dev --port 8787  # Worker + assets
```

本地首次使用：打开 `/admin` 添加一个 DeepSeek 官方分组（或任何 OpenAI 兼容分组），回到 `/` 选择模型即可聊天。
本地环境未设置 `ADMIN_PASSWORD` 时管理接口无需鉴权（仅建议本地）。

### 本地密钥

在项目根创建 `.dev.vars`（已在 `.gitignore` 中）：

```dotenv
ADMIN_PASSWORD=change-me
# ACCESS_PASSWORD=
# DEEPSEEK_API_KEY_FALLBACK=sk-...
```

## 从 cfai 迁移

`nextai` 已将 `CONFIG_KV` 指向 `cfai` 的原 KV namespace，因此配置、会话同步和分享记录可直接保留：

- `next-chat:config:v1` 在读取时兼容，写入后升级为 `next-chat:config:v2`
- `next-chat:conv:<clientId>:<conversationId>` 会话格式保持兼容
- `next-chat:share:<id>` 分享快照格式保持兼容
- 新增账号、套餐、额度和用量 Ledger 位于 Cloudflare D1 `nextai-db`

初始化或升级云端数据库：

```bash
pnpm d1:migrate:remote
```

账号接口：

```text
POST /api/account/register
POST /api/account/login
GET  /api/account/session
POST /api/account/logout
```

管理用量接口需要管理员密码或已登录管理员账号：

```text
GET  /api/admin/billing/overview
GET  /api/admin/billing/timeline?days=30
GET  /api/admin/billing/plans
GET  /api/admin/billing/model-multipliers
POST /api/admin/billing/model-multipliers
```

## 部署

```bash
# 1) 创建 KV 命名空间，把返回的 id 填入 wrangler.jsonc 的 kv_namespaces.id
npx wrangler kv namespace create CONFIG_KV

# 2) 配置密钥（生产）
npx wrangler secret put ADMIN_PASSWORD
# 可选
npx wrangler secret put ACCESS_PASSWORD
npx wrangler secret put DEEPSEEK_API_KEY_FALLBACK

# 3) 构建并部署
pnpm deploy            # = pnpm build && wrangler deploy
```

部署后：

1. 访问 `/admin`，用管理员密码登录。
2. 一键接入 **DeepSeek 官方**（用于聊天、原生联网、语音）和/或其它供应商。
3. 回到 `/` 选择模型开始聊天。

## 能力优先级（产品契约）

| 场景 | 行为 |
|---|---|
| 聊天模型 = DeepSeek | 原样转发 Anthropic 请求，原生深度思考、联网、引用、自动标题 |
| 聊天模型 ≠ DeepSeek，开启联网 | Worker 先用 **DeepSeek 官方**检索，把来源注入当前模型回答；UI 展示来源 |
| 未配置 DeepSeek Key，开启联网 | 明确报错并引导到管理台；仅当管理员开启「兜底搜索」才用 Bing/DDG |
| 任意聊天模型，语音 | ASR/TTS 始终走 DeepSeek 官方；未配置时按钮不可用并提示原因 |

## API 契约

| 路径 | 用途 |
|---|---|
| `GET /api/meta` | 站点状态、`search` / `speech` 能力、`adminRequired` / `accessRequired` |
| `GET /api/models` | 启用模型（含 provider / vision / speech / search 标记） |
| `POST /api/chat` · `/anthropic/v1/messages` | 聊天 SSE（Anthropic 兼容事件） |
| `POST /anthropic/v1/files` · `DELETE .../files/:id` | 文件兼容端点 |
| `POST /api/files` | 文件上传解析 |
| `POST /api/speech/asr` · `/tts` · `/v1/tools/*` | 语音 |
| `GET/POST/DELETE /api/conversations` | 云同步（`x-client-id`） |
| `POST /api/share` · `GET /api/share/:id` | 分享 |
| `/api/admin/*` | 管理台（`x-admin-password`） |

SSE 事件：`message_start` / `content_block_start` / `content_block_delta` / `content_block_stop` / `message_delta` / `message_stop`，`event: error` 表示流内错误。

## 校验

```bash
pnpm check    # worker + app 的 TypeScript 类型检查
pnpm build    # 前端构建
npx wrangler dev   # 本地 Worker
```

## 数据与隐私

- 供应商密钥只存服务端（KV / secret），接口只返回掩码。
- 会话与原始附件默认存浏览器 IndexedDB；开启「云端同步」后仅同步可读正文到站点 KV。
- 上传的附件在 Worker 内解析后存 KV，30 天后过期。
- 分享链接为公开只读快照，30 天后过期。

## 许可证

前端来自 `deepseek-ai/chat-demo`，遵循其 MIT 许可；见 `app/LICENSE`。Worker 与适配代码同样以 MIT 发布。
