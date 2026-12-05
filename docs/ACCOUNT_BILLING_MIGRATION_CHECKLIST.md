# cfai → nextai 迁移、账号与套餐实施清单

## 目标

- 在 Cloudflare 上沿用 `cfai` 的 KV 数据，让已有供应商配置、云端会话和分享链接在 `nextai` 中继续可用。
- 为 `nextai` 增加账号、套餐、模型倍率、额度扣减和用量统计。
- 在管理台提供可靠的 Token / 积分消耗统计与套餐管理。
- 保持流式聊天、匿名访问策略和现有 `cfai` KV key 格式兼容；切换前做好备份和回滚方案。

## 当前状态

### 已完成

- [x] `nextai` 的 `CONFIG_KV` 已指向 `cfai` 使用的 namespace：`6555762b7026422dbb7ac93f0b703f33`。
- [x] 配置读取兼容 `next-chat:config:v1`，新配置写入 v2。
- [x] 会话和分享继续使用原有 KV key 前缀及兼容数据形状：
  - `next-chat:conv:<clientId>:<conversationId>`
  - `next-chat:share:<id>`
- [x] 创建 Cloudflare D1 `nextai-db`，并在远程应用 `0001_accounts_billing.sql`。
- [x] D1 初始表已创建：用户、登录会话、设备、套餐、订阅、模型倍率、用量流水、按日汇总、额度调整。
- [x] 增加 `/api/account/register|login|session|logout` 后端入口及密码哈希、Session Cookie。
- [x] 增加初始免费、专业、企业套餐记录。
- [x] 增加模型倍率计算、聊天 usage 记录和部分订阅额度扣减逻辑。
- [x] 增加管理接口 `/api/admin/billing/overview|timeline|plans|model-multipliers`。
- [x] Admin 增加用量/趋势/模型排行/用户排行视图。
- [x] 已通过 `pnpm check`、`pnpm build`；远程 D1 migration 成功。

### 已完成（第二轮）

- [x] **聊天端账号体验**：登录/注册弹窗、聊天准入 Gate（未登录拦截）、设置页账号与套餐额度展示、退出登录。
- [x] **账号请求凭证**：同源 HttpOnly Cookie + `x-client-id` 设备绑定；本地 http 不加 `Secure`（避免 dev 丢 Cookie）；登录/注册后刷新账号态。
- [x] **安全首管**：取消“首个注册即 admin”；改为 `ADMIN_BOOTSTRAP_SECRET` 显式引导密钥，否则注册只能是普通用户。
- [x] **DeepSeek usage**：`pipeWithUsage` 不缓冲旁路解析最终 `message_delta.usage`，字节原样透传。
- [x] **缓存/推理 token**：`usage_events` 全量记录 input/cached/cache_creation/output/reasoning；未知写 NULL，`usage_status` 区分 reported/partial/unknown。
- [x] **额度一致性**：`billing_requests` 账本 + 原子预扣/结算/退款；失败/取消退款，未知用量保留预扣（最低收费）。
- [x] **周期额度**：日/自然月额度与重置时间；预扣在 D1 batch 内完成重置与扣减。
- [x] **未登录策略**：默认需登录（`ANONYMOUS_CHAT=true` 才允许匿名，且不计费）。
- [x] **倍率配置 UI**：Admin 「模型倍率」页，增改、启停、最低收费。
- [x] **套餐和用户管理**：Admin 「套餐」「用户与额度」「审计」页，分配套餐、调整额度、禁用、审计查看。
- [x] **统计完整性**：时间范围/供应商/模型/状态筛选、明细、CSV 导出；`usage_daily` 改 `user_key` 修复 NULL UPSERT。
- [x] **Dashboard 可视化**：SVG 折线图展示输入/缓存/输出/推理/积分 + 成功率。
- [x] **模型上架与路由**：一个公开模型可挂多个「供应商分组 + 上游模型」候选，按优先级自动故障转移；聊天页只暴露公开模型。
- [x] **模型列表样式**：选择器按供应商分组，带 AI logo 徽标与精致选中态。
- [x] **搜索阻塞修复**：非 DeepSeek 模型的预搜索改为「12s 预算 + 失败/超时降级直答」，不再卡死；修复所有模型被强塞“DeepSeek 身份”的提示词 bug。
- [x] **同步语义**：新增/同步的模型默认**不上架**，需管理员显式勾选；支持多选批量上架/下架/删除。`/api/admin/sync` 明确为「获取模型列表」。

### 未完成 / 需要接手

- [ ] **旧数据核验**：确认 cfai namespace 内文件 key、TTL、分享数据形状；备份 key 清单及配置值，并验证旧同步码和分享链接。
- [ ] **部署验证**：生产 Worker 配置包含 D1 binding；检查 secret、迁移执行情况，并进行部署后 smoke test。
- [ ] **自动化测试**：补充账号认证、额度并发、usage SSE 解析、套餐周期、管理鉴权和迁移兼容测试。

## 推荐推进顺序

1. 先修安全与计费正确性：首个管理员 bootstrap、认证检查、原子额度预扣/结算、失败退款。
2. 采集所有 provider 的最终 usage，包括 DeepSeek SSE passthrough。
3. 实现聊天端账号入口，定义未登录访问策略和登录后的会话/设备绑定行为。
4. 完成套餐周期、日/月限额、模型倍率 UI 和 Admin 用户/套餐管理。
5. 完善 Admin 图表与用量查询、筛选、导出。
6. 增加测试；完成 KV 数据核对、备份、上线 smoke test 和回滚说明。

## 关键路径

- KV/D1 配置：`wrangler.jsonc`
- D1 schema：`migrations/0001_accounts_billing.sql`
- Worker 路由：`worker/src/index.ts`
- 账号服务：`worker/src/services/accounts.ts`
- 计费服务：`worker/src/services/billing.ts`
- 聊天入口：`worker/src/routes/chat.ts`
- Provider usage 解析：`worker/src/providers/openai.ts`、`worker/src/providers/commandcode.ts`、`worker/src/providers/deepseek.ts`
- SSE 封装：`worker/src/lib/anthropic.ts`
- 聊天 API client：`app/src/services/api/client.ts`
- 聊天设置页：`app/src/components/settings/SettingsDialog.tsx`
- Admin：`app/public/admin.js`、`app/public/admin.html`

## 验收标准

- 已有 `cfai` 配置、同步码对应会话及有效分享链接在 `nextai` 可读。
- 普通用户不能调用管理接口；未认证用户按明确策略访问聊天。
- 并发请求不能绕过套餐额度，取消/失败不会错误扣费，实际 usage 可审计。
- DeepSeek、OpenAI 兼容、Command Code 均尽可能记录真实用量；未知用量有明确状态。
- 管理台能按日查看输入/输出/缓存/推理 Token、积分、模型、用户、成功/失败请求，并管理套餐和倍率。
- `pnpm check`、`pnpm build`、数据库 migration 和相关自动化测试通过。
- 上线前有 KV 备份记录与回滚步骤。
