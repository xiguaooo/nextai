# chat-demo（Worker 托管改造版）

[English](README.md) | 简体中文

上游 [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo) 前端，改造为运行在单个 Cloudflare Worker 之后：Worker 统一托管供应商密钥，浏览器只与同源 Worker 通信（相对路径 `/anthropic`、`/v1/tools`、`/api`），永远拿不到 DeepSeek Key。

## 相对上游的改动

- **不再由浏览器持有 Key**：原来的 API Key 设置改为 **模型选择**，数据来自 `GET /api/models`；请求指向 Worker 的相对路径。
- **站点能力**：`src/services/site.ts` 加载 `/api/meta` 与 `/api/models`，语音与联网是否可用由服务端契约决定。
- **新增能力**：可选的 **云端同步** 与 **分享链接**（`src/services/chat/sync.ts`、`src/services/chat/share.ts`）。
- **可选访问密码**：站点配置了 `ACCESS_PASSWORD` 时可在设置中填写。

## 功能

- 多会话、自动标题、重命名与删除；编辑提问、重新生成和切换消息分支。
- 流式回答、深度思考、智能搜索、链接阅读与来源引用；支持停止和符合条件的继续生成。
- 附件上传、粘贴与拖拽，语音输入和回复朗读；移动端录音时输入框首行显示实时频谱。
- Markdown、代码高亮、KaTeX 公式和 Mermaid 图表。
- 简体中文与英文、浅色与深色主题、移动端布局、位置设置、历史导入导出、云端同步与分享。

## 运行

安装 Node.js 22+ 与 pnpm，在仓库根目录：

```sh
pnpm --dir app install
pnpm --dir app dev     # 前端 :8090，接口代理到 8787 的 wrangler dev
```

另开一个终端启动 Worker：

```sh
npx wrangler dev --port 8787
```

打开 http://localhost:8090。首次使用请到 `/admin` 配置供应商。

## 数据

设置保存在浏览器 localStorage，会话及附件原件保存在 IndexedDB。供应商密钥只存在 Worker 侧（KV / secret），前端永不持有。开启「云端同步」后，可读正文会增量同步到站点 KV；分享链接是公开只读快照。

设置中的历史导入导出使用 ZIP 格式。格式与保留范围见[历史导入导出](src/services/chat/history/README.md)。

## 开发

| 命令          | 用途                |
| ------------- | ------------------- |
| `pnpm dev`    | 启动开发服务器      |
| `pnpm build`  | 构建到 `dist/`      |
| `pnpm type`   | TypeScript 类型检查 |
| `pnpm lint`   | oxlint 检查         |
| `pnpm format` | oxfmt 格式化        |

`rspack.config.ts` 使用空的 API 源以保持同源，开发时把接口路径代理到 `wrangler dev`。构建会把 `public/`（管理台与分享页）拷进 `dist/`。

聊天通过 Worker 提供的 Anthropic 兼容 Messages / Files 接口使用所选模型；语音走 ASR / TTS，由 DeepSeek 支撑。附件由 Worker 解析，前端保持原有 Files API 调用不变。

```text
src/
  app/                 应用布局、主题与全局样式
  components/          聊天、设置、Markdown 等界面组件
  i18n/                中英文文案
  services/
    api/               API 请求、SSE 与协议类型
    chat/              会话、消息分支、本地存储、历史导入导出、云同步与分享
    markdown/          Markdown 解析、代码高亮与图表
    speech/            录音与朗读
  utils/               通用工具
```

## 许可证

[MIT](LICENSE)。构建会将许可证复制到 `dist/LICENSE`，分发时请一并保留；第三方依赖遵循各自的许可证。
