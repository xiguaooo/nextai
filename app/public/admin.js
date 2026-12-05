/* 管理台：纯前端脚本，只通过 /api/admin/* 与 Worker 交互。密钥只存服务端，界面只显示掩码。 */

const $ = (selector, root) => (root || document).querySelector(selector)
const ADMIN_KEY = 'nextchat.admin.password'

let password = sessionStorage.getItem(ADMIN_KEY) || localStorage.getItem(ADMIN_KEY) || ''
let state = {
  tab: 'providers',
  groups: [],
  presets: [],
  capabilities: {},
  searchFallback: false,
  adminRequired: true,
  presetDraft: null,
  draftGroup: null,
  usage: null,
  usageFilter: { days: 30, granularity: 'day', provider: '', model: '', status: '' },
  multipliers: null,
  multiplierDraft: null,
  plans: null,
  planDraft: null,
  users: null,
  userDraft: null,
  audit: null,
  published: null,
  publishedDraft: null,
  /** 每个分组已勾选的模型 id 集合，用于批量操作 */
  pickedModels: {},
}

const PROVIDER_LABEL = {
  deepseek: 'DeepSeek 官方',
  commandcode: 'Command Code',
  google: 'Google AI Studio',
  openai: 'OpenAI 兼容',
}

const PRESET_BASE = {
  deepseek: 'https://api.deepseek.com',
  commandcode: 'https://api.commandcode.ai',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openai: '',
}

const TABS = [
  { id: 'providers', label: '供应商与模型', icon: '◆' },
  { id: 'published', label: '上架与路由', icon: '⇄' },
  { id: 'usage', label: '用量统计', icon: '▥' },
  { id: 'plans', label: '套餐', icon: '◈' },
  { id: 'multipliers', label: '模型倍率', icon: '×' },
  { id: 'users', label: '用户与额度', icon: '☰' },
  { id: 'audit', label: '审计', icon: '❏' },
  { id: 'guide', label: '部署说明', icon: '≡' },
]

const toast = (() => {
  const el = () => $('#toast')
  let timer = 0
  return (message, isError = false) => {
    const node = el()
    node.textContent = message
    node.classList.toggle('error', isError)
    node.hidden = false
    node.classList.add('show')
    clearTimeout(timer)
    timer = setTimeout(() => {
      node.classList.remove('show')
      setTimeout(() => (node.hidden = true), 220)
    }, 2800)
  }
})()

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const api = async (path, options = {}) => {
  let response
  try {
    response = await fetch(`/api/admin${path}`, {
      ...options,
      headers: { 'content-type': 'application/json', 'x-admin-password': password, ...(options.headers || {}) },
    })
  } catch {
    throw new Error('无法连接到后端，请检查网络')
  }
  const text = await response.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { error: { message: text } }
  }
  if (!response.ok) {
    const error = new Error(body?.error?.message || `请求失败（${response.status}）`)
    error.status = response.status
    if (response.status === 401) showLogin('管理员密码不正确或已失效')
    throw error
  }
  return body
}

/* ---------------- 渲染 ---------------- */

const render = () => {
  $('#admNav').innerHTML = TABS.map(
    (tab) =>
      `<button class="adm-nav-item${tab.id === state.tab ? ' active' : ''}" data-tab="${tab.id}">
        <span class="ico">${tab.icon}</span><span>${tab.label}</span>
      </button>`
  ).join('')

  if (state.tab === 'guide') {
    $('#admTitle').textContent = '部署说明'
    $('#admSubtitle').textContent = '环境变量、接口路径与几个容易踩的坑'
    $('#admBody').innerHTML = guideHtml()
    return
  }

  if (state.tab === 'published') {
    $('#admTitle').textContent = '上架与路由'
    $('#admSubtitle').textContent = '一个公开模型可挂多个供应商模型，按优先级自动故障转移'
    $('#admBody').innerHTML = publishedHtml()
    if (!state.published) loadPublished()
    return
  }

  if (state.tab === 'usage') {
    $('#admTitle').textContent = '用量统计'
    $('#admSubtitle').textContent = '输入 / 输出 / 缓存 / 推理 Token、积分与请求成功率'
    $('#admBody').innerHTML = usageHtml()
    if (!state.usage) loadUsage()
    return
  }

  if (state.tab === 'plans') {
    $('#admTitle').textContent = '套餐'
    $('#admSubtitle').textContent = '日/月额度、并发与输出上限'
    $('#admBody').innerHTML = plansHtml()
    if (!state.plans) loadPlans()
    return
  }

  if (state.tab === 'multipliers') {
    $('#admTitle').textContent = '模型倍率'
    $('#admSubtitle').textContent = '按供应商与模型设置积分倍率和最低收费'
    $('#admBody').innerHTML = multipliersHtml()
    if (!state.multipliers) loadMultipliers()
    return
  }

  if (state.tab === 'users') {
    $('#admTitle').textContent = '用户与额度'
    $('#admSubtitle').textContent = '分配套餐、调整额度、禁用账号'
    $('#admBody').innerHTML = usersHtml()
    if (!state.users) loadUsers()
    return
  }

  if (state.tab === 'audit') {
    $('#admTitle').textContent = '审计'
    $('#admSubtitle').textContent = '管理操作与额度调整记录'
    $('#admBody').innerHTML = auditHtml()
    if (!state.audit) loadAudit()
    return
  }

  const enabled = state.groups.reduce(
    (sum, group) => sum + group.models.filter((m) => m.enabled !== false).length,
    0
  )
  $('#admTitle').textContent = '供应商与模型'
  $('#admSubtitle').textContent = state.groups.length
    ? `${state.groups.length} 个供应商 · ${enabled} 个模型对外开放`
    : '还没有接入任何供应商'
  $('#admBody').innerHTML = noticeHtml() + providersHtml()
}

const noticeHtml = () => {
  if (state.adminRequired) return ''
  return `<div class="notice">
    <strong>未设置管理员密码</strong>
    <span>当前 <code>ADMIN_PASSWORD</code> 为空，任何知道 <code>/admin</code> 的人都能改配置。线上请用
    <code>wrangler secret put ADMIN_PASSWORD</code> 设置。</span>
  </div>`
}

const capabilitiesHtml = () => {
  const caps = state.capabilities || {}
  const item = (label, ok, note) =>
    `<div class="card" style="padding:12px 14px;margin:0">
      <div style="color:var(--muted);font-size:12px">${label}</div>
      <div style="margin-top:6px;font-weight:600">
        <span class="pill ${ok ? 'ok' : ''}" style="display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:12px;color:${
          ok ? 'var(--ok)' : 'var(--danger)'
        };background:${ok ? 'var(--ok-soft)' : 'var(--danger-soft)'}">${ok ? '可用' : '未配置'}</span>
      </div>
      <div style="color:var(--muted);font-size:11.5px;margin-top:6px">${note}</div>
    </div>`
  return `<div class="section-block">
    <div class="section-block-head"><h2>能力状态</h2></div>
    <p class="section-desc">联网与语音始终优先使用 DeepSeek 官方能力；即使聊天模型不是 DeepSeek 也一样。</p>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px">
      ${item('DeepSeek 官方 Key', caps.deepseekKey, caps.deepseekKey ? (caps.deepseekFromEnv ? '来自环境变量' : '已配置') : '未配置')}
      ${item('联网搜索', caps.search, caps.deepseekKey ? '优先 DeepSeek 官方' : state.searchFallback ? 'Bing/DDG 兜底' : '需配置官方或开启兜底')}
      ${item('语音 ASR / TTS', caps.speech, caps.speech ? '使用 DeepSeek 官方' : '需配置 DeepSeek 官方 Key')}
    </div>
  </div>`
}

const providersHtml = () => `
  ${capabilitiesHtml()}
  <section class="section-block">
    <div class="section-block-head"><h2>快速接入</h2></div>
    <p class="section-desc">选一个官方供应商，粘贴 Key 就能用。Google AI Studio 接入时会自动拉取可用模型。</p>
    <div class="preset-grid">${presetCardsHtml()}</div>
    ${state.presetDraft ? presetFormHtml(state.presetDraft) : ''}
  </section>
  <section class="section-block">
    <div class="section-block-head">
      <h2>供应商</h2>
      <button class="btn btn-ghost" data-act="add-group">＋ 自定义分组</button>
    </div>
    <p class="section-desc">Key 只存服务端，接口返回掩码。开关控制模型是否出现在聊天页的选择器里。</p>
    ${state.draftGroup ? draftCardHtml() : ''}
    ${state.groups.map(groupCardHtml).join('') || (state.draftGroup ? '' : '<div class="card"><p class="model-empty" style="margin:0">还没有供应商。用上面的快速接入最省事，也可以手动新建一个 OpenAI 兼容分组。</p></div>')}
  </section>
  <section class="section-block">
    <div class="section-block-head"><h2>能力开关</h2></div>
    <p class="section-desc">默认关闭。未配置 DeepSeek 官方 Key 时，联网只会在开启兜底后使用 Bing/DDG。</p>
    <div class="card" style="display:flex;align-items:center;gap:10px;padding:14px 16px;margin:0">
      <button class="switch" data-act="toggle-fallback" aria-checked="${state.searchFallback === true}" role="switch" aria-label="兜底搜索"></button>
      <span style="font-size:13px">允许 Bing/DDG 兜底搜索（默认关闭）</span>
    </div>
  </section>
`

const presetCardsHtml = () => {
  const list = state.presets.filter((preset) => preset.id !== 'openai')
  if (!list.length) return ''
  return list
    .map((preset) => {
      const connected = state.groups.some((group) => group.provider === preset.id)
      const active = state.presetDraft && state.presetDraft.provider === preset.id
      return `<button class="preset-card${active ? ' active' : ''}" data-act="use-preset" data-provider="${escapeHtml(preset.id)}">
        <span class="preset-top">
          <span class="brand-mark">◆</span>
          <span class="preset-name">${escapeHtml(preset.name)}</span>
          ${connected ? '<span class="preset-badge">已接入</span>' : ''}
        </span>
        <span class="preset-desc">${escapeHtml(preset.hint)}</span>
        <span class="preset-models">${escapeHtml(
          (preset.models || [])
            .map((model) => (typeof model === 'string' ? model : model.displayName || model.id))
            .join(' · ')
        )}</span>
      </button>`
    })
    .join('')
}

const presetFormHtml = (draft) => {
  const preset = state.presets.find((item) => item.id === draft.provider)
  if (!preset) return ''
  return `<div class="preset-form" data-provider="${escapeHtml(preset.id)}">
    <div class="preset-form-head">
      <span class="brand-mark">◆</span>
      <span>接入 ${escapeHtml(preset.name)}</span>
      <span style="flex:1"></span>
      <button class="icon-btn" data-act="cancel-preset" aria-label="取消">✕</button>
    </div>
    <div class="field">
      <label for="presetKey">API Key</label>
      <input id="presetKey" type="password" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(preset.keyPlaceholder)}" />
    </div>
    <div class="preset-form-foot">
      <p>请求地址固定为 <code>${escapeHtml(preset.baseUrl || '—')}</code>${
        preset.id === 'google' ? '，保存时自动获取模型。' : `；保存后自动带上 ${(preset.models || []).length} 个模型。`
      }</p>
      <button class="btn btn-primary" data-act="connect-preset">一键接入</button>
    </div>
  </div>`
}

const draftCardHtml = () => {
  const d = state.draftGroup
  return `<div class="card focus" data-gid="__new__">
    <div class="card-head">
      <span class="brand-mark">＋</span>
      <input class="card-title-input" data-field="name" value="${escapeHtml(d.name || '')}" placeholder="分组名称，例如 我的网关" />
      <span class="tag">新分组</span>
      <button class="btn btn-danger" data-act="cancel-draft">取消</button>
    </div>
    <div class="field">
      <label>供应商类型</label>
      <select data-field="provider">
        <option value="openai"${d.provider === 'openai' ? ' selected' : ''}>OpenAI 兼容接口</option>
        <option value="deepseek"${d.provider === 'deepseek' ? ' selected' : ''}>DeepSeek 官方</option>
        <option value="commandcode"${d.provider === 'commandcode' ? ' selected' : ''}>Command Code</option>
        <option value="google"${d.provider === 'google' ? ' selected' : ''}>Google AI Studio</option>
      </select>
    </div>
    <div class="field">
      <label>请求 URL</label>
      <input data-field="baseUrl" value="${escapeHtml(d.baseUrl || '')}" placeholder="https://api.openai.com/v1" spellcheck="false" />
      <p class="hint">填到 /v1 为止，服务端会自己拼 /chat/completions 与 /models。</p>
    </div>
    <div class="field">
      <label>每分钟请求上限 RPM（可选）</label>
      <input data-field="rpm" type="number" min="0" placeholder="例如 60" />
    </div>
    <div class="field">
      <label>API Key</label>
      <input data-field="apiKey" type="password" autocomplete="new-password" spellcheck="false" placeholder="sk-..." />
    </div>
    <div class="card-actions">
      <button class="btn btn-primary" data-act="save-draft">保存并获取模型</button>
      <span class="card-status">保存后会立刻尝试同步一次模型列表</span>
    </div>
  </div>`
}

const groupCardHtml = (group) => {
  const models = Array.isArray(group.models) ? group.models : []
  const available = Array.isArray(group.available) ? group.available : []
  const enabled = models.filter((model) => model.enabled !== false).length
  const picked = state.pickedModels[group.id] || new Set()

  const rows = models
    .map((model) => {
      const on = model.enabled !== false
      const checked = picked.has(model.id)
      return `<div class="model-row${on ? '' : ' is-off'}${checked ? ' is-picked' : ''}" data-mid="${escapeHtml(model.id)}">
        <input type="checkbox" class="model-check" data-act="pick-model" ${checked ? 'checked' : ''} aria-label="选择模型" />
        <span class="model-id" title="${escapeHtml(model.id)}">${escapeHtml(model.id)}</span>
        <input class="model-name-input" data-mfield="displayName" value="${escapeHtml(model.displayName || '')}" placeholder="展示名称" />
        <button class="switch" type="button" role="switch" aria-checked="${on}" data-act="toggle-model" aria-label="启用模型"></button>
        <button class="model-remove" type="button" data-act="remove-model" aria-label="删除模型" title="从列表删除">✕</button>
      </div>`
    })
    .join('')

  const pool = available.filter((id) => !models.some((model) => model.id === id))
  const pickedCount = picked.size
  const batchBar = models.length
    ? `<div class="model-batch">
        <label class="model-batch-all"><input type="checkbox" data-act="pick-all-models" ${pickedCount && pickedCount === models.length ? 'checked' : ''} /> 全选</label>
        <span class="model-batch-count">${pickedCount ? `已选 ${pickedCount}` : '勾选后可批量操作'}</span>
        <span style="flex:1"></span>
        <button class="btn btn-ghost" data-act="batch-enable" ${pickedCount ? '' : 'disabled'}>批量上架</button>
        <button class="btn btn-ghost" data-act="batch-disable" ${pickedCount ? '' : 'disabled'}>批量下架</button>
        <button class="btn btn-danger" data-act="batch-remove" ${pickedCount ? '' : 'disabled'}>批量删除</button>
      </div>`
    : ''

  return `<div class="card" data-gid="${escapeHtml(group.id)}" data-provider="${escapeHtml(group.provider)}">
    <div class="card-head">
      <span class="brand-mark">◆</span>
      <input class="card-title-input" data-field="name" value="${escapeHtml(group.name || '')}" placeholder="分组名称" />
      <span class="tag${group.provider === 'openai' ? '' : ' brand'}">${escapeHtml(PROVIDER_LABEL[group.provider] || group.provider)}</span>
      <button class="btn btn-danger" data-act="delete-group">删除</button>
    </div>
    <div class="field">
      <label>API Key</label>
      <input data-field="apiKey" type="password" autocomplete="new-password" spellcheck="false"
        placeholder="${escapeHtml(group.hasKey ? `已保存 ${group.apiKey}，留空保持不变` : 'sk-...')}" />
    </div>
    <div class="field">
      <label>请求 URL</label>
      <input data-field="baseUrl" value="${escapeHtml(group.baseUrl || '')}" placeholder="https://api.deepseek.com" spellcheck="false" />
    </div>
    <div class="field">
      <label>每分钟请求上限 RPM（0 或留空为不限）</label>
      <input data-field="rpm" type="number" min="0" value="${group.rpm ?? ''}" placeholder="例如 60" />
    </div>
    <div class="card-actions">
      <button class="btn btn-ghost" data-act="sync">同步最新模型</button>
      <button class="btn btn-primary" data-act="save-group">保存</button>
      <span class="card-status">${models.length ? `${enabled}/${models.length} 个已上架` : '还没有模型'}${
        group.apiBase ? ` · ${escapeHtml(group.apiBase)}` : ''
      }</span>
    </div>
    <div class="model-section">
      <div class="model-section-head"><strong>已上架模型</strong><span>开关决定是否出现在聊天页；勾选后可批量上下架 / 删除</span></div>
      ${batchBar}
      <div class="model-list">${rows || '<div class="model-empty">还没有模型。点「同步最新模型」拉取，或从下方可用模型加入。</div>'}</div>
      ${
        pool.length
          ? `<div class="pool">
              <div class="pool-head">
                <span>可用模型 ${pool.length}（默认不上架）</span>
                <span>
                  <button class="pool-mini" data-act="pool-add-all">全部加入（不启用）</button>
                </span>
              </div>
              <div class="pool-chips">${pool
                .slice(0, 200)
                .map(
                  (id) =>
                    `<button class="pool-chip" data-act="add-model-id" data-id="${escapeHtml(id)}">＋ ${escapeHtml(id)}</button>`
                )
                .join('')}</div>
            </div>`
          : ''
      }
      <div class="add-model">
        <input placeholder="手动添加模型 ID，例如 gpt-4o-mini" spellcheck="false" data-add-input />
        <button class="btn btn-ghost" data-act="add-model">添加（不启用）</button>
      </div>
    </div>
  </div>`
}

const guideHtml = () => {
  const rows = [
    ['ADMIN_PASSWORD', '管理台密码。保护 <code>/api/admin/*</code>；未设置时任何人都能改配置。'],
    ['ADMIN_BOOTSTRAP_SECRET', '可选：注册管理员账号所需的引导密钥。未设置时无法通过注册获得 admin。'],
    ['ANONYMOUS_CHAT', '可选：<code>true</code> 允许未登录聊天（不计费）。默认 <code>false</code>，仅登录用户可用。'],
    ['ACCESS_PASSWORD', '可选：站点访问密码。设置后聊天、上传、语音都需要它。'],
    ['DEEPSEEK_API_KEY_FALLBACK', '可选：DeepSeek 官方 Key 兜底，一般建议在管理台配置。'],
    ['CMD_CODE_DEFAULT_EFFORT', 'Command Code 默认思考强度：<code>low</code> / <code>medium</code> / <code>high</code> / <code>max</code>。'],
    ['CONFIG_KV', 'KV 命名空间绑定。供应商与模型存在 <code>next-chat:config:v2</code>。'],
    ['NEXTAI_DB', 'D1 数据库绑定。账号、套餐、用量与额度账本都在这里。'],
  ]
  const ifaces = [
    ['GET /api/meta', '站点状态、联网与语音能力、是否需要管理员密码、是否允许匿名聊天。'],
    ['GET /api/models', '聊天页选择器的模型清单，只返回已启用的模型。'],
    ['GET|POST /api/admin/published · DELETE /:id', '上架模型路由：一个公开模型挂多个候选供应商模型，按优先级自动故障转移。'],
    ['POST /api/account/register|login|session|logout', '账号注册、登录、会话读取与退出；凭证为 HttpOnly Cookie。'],
    ['POST /api/chat', 'Anthropic 兼容 SSE 流式转发，内部兼容 DeepSeek / OpenAI / Command Code / Google。'],
    ['GET /api/admin/billing/overview|timeline|events|export', '用量概览、趋势、明细与导出，支持时间范围 / 供应商 / 模型 / 状态筛选。'],
    ['GET|POST /api/admin/billing/plans', '套餐列表与创建/修改（日/月额度、并发、输出上限）。'],
    ['GET|POST /api/admin/billing/model-multipliers', '模型倍率读取与保存。'],
    ['GET|POST /api/admin/billing/users', '用户列表；<code>POST /users/:id</code> 分配套餐、调整额度、禁用账号。'],
    ['GET /api/admin/billing/audit|adjustments', '管理操作审计与额度调整记录。'],
    ['POST /api/admin/presets', '一键接入官方供应商；Google 会同时获取模型。'],
    ['POST /api/admin/sync', '拉取上游模型列表；Google 走原生 models 接口。'],
  ]
  const row = ([key, value]) =>
    `<div class="guide-row"><div class="guide-key">${key}</div><div class="guide-value">${value}</div></div>`
  return `
    <section class="section-block">
      <div class="section-block-head"><h2>环境变量</h2></div>
      <p class="section-desc">线上用 <code>wrangler secret put 变量名</code> 写入，不要写进 wrangler 配置的 vars，否则会遮蔽真实值。</p>
      <div class="guide-list">${rows.map(row).join('')}</div>
    </section>
    <section class="section-block">
      <div class="section-block-head"><h2>接口</h2></div>
      <div class="guide-list">${ifaces.map(row).join('')}</div>
    </section>
    <section class="section-block">
      <div class="section-block-head"><h2>接入方式</h2></div>
      <div class="guide-list">
        ${row(['DeepSeek 官方', '粘贴 sk- Key。聊天走 Anthropic 兼容接口，原生联网、深度思考、引用与语音。'])}
        ${row(['Command Code', '粘贴 user_ Key。服务端把 OpenAI 协议翻译成 /alpha/generate 信封。'])}
        ${row(['Google AI Studio', '粘贴 AIza Key。使用 OpenAI 兼容端点，接入时自动获取 Gemini 模型。'])}
        ${row(['OpenAI 兼容', '填到 /v1 为止的地址与 Key，服务端拼接 /chat/completions 与 /models。'])}
      </div>
    </section>
  `
}

/* ---------------- 交互 ---------------- */

const showLogin = (error) => {
  $('#loginView').hidden = false
  $('#adminView').hidden = true
  const node = $('#loginError')
  if (error) {
    node.textContent = error
    node.hidden = false
  } else {
    node.hidden = true
  }
}

const showAdmin = () => {
  $('#loginView').hidden = true
  $('#adminView').hidden = false
}

const fmtNum = (value) => Number(value || 0).toLocaleString('zh-CN')
const fmtPct = (num, den) => (den > 0 ? `${((num / den) * 100).toFixed(1)}%` : '—')

/** SVG 折线图：把多条序列按同一最大值缩放，输出可读的响应式图表。 */
const lineChart = (rows, series, { height = 160 } = {}) => {
  if (!rows.length) return '<div style="color:var(--muted);padding:12px 0">暂无记录</div>'
  const width = 720
  const pad = { top: 12, right: 12, bottom: 26, left: 40 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom
  const max = Math.max(1, ...rows.flatMap((row) => series.map((s) => Number(row[s.key] || 0))))
  const x = (i) => pad.left + (rows.length === 1 ? innerW / 2 : (i / (rows.length - 1)) * innerW)
  const y = (v) => pad.top + innerH - (Number(v || 0) / max) * innerH
  const paths = series.map((s) => {
    const points = rows.map((row, i) => `${x(i).toFixed(1)},${y(row[s.key]).toFixed(1)}`).join(' ')
    return `<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${points}" />`
  }).join('')
  const grid = [0, 0.25, 0.5, 0.75, 1].map((r) => {
    const gy = pad.top + innerH * r
    return `<line x1="${pad.left}" y1="${gy}" x2="${width - pad.right}" y2="${gy}" stroke="var(--line)" stroke-dasharray="3 3" />
      <text x="${pad.left - 6}" y="${gy + 4}" text-anchor="end" font-size="10" fill="var(--muted)">${fmtNum(Math.round(max * (1 - r)))}</text>`
  }).join('')
  const step = Math.ceil(rows.length / 8)
  const labels = rows.map((row, i) => (i % step === 0
    ? `<text x="${x(i)}" y="${height - 8}" text-anchor="middle" font-size="10" fill="var(--muted)">${escapeHtml(String(row.bucket ?? row.day ?? '').slice(5))}</text>`
    : '')).join('')
  const legend = series.map((s) =>
    `<span style="display:inline-flex;align-items:center;gap:5px;font-size:12px">
      <span style="width:10px;height:10px;border-radius:3px;background:${s.color}"></span>${s.label}</span>`
  ).join('')
  return `<div style="overflow-x:auto">
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="用量趋势">
      ${grid}${paths}${labels}
    </svg>
    <div style="display:flex;flex-wrap:wrap;gap:14px;margin-top:8px">${legend}</div>
  </div>`
}

const usageFilterBar = () => {
  const f = state.usageFilter
  return `<div class="card" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:12px 16px;margin:0 0 16px">
    <label style="font-size:12px;color:var(--muted)">时间范围
      <select data-ufield="days">
        ${[7, 30, 90].map((d) => `<option value="${d}"${Number(f.days) === d ? ' selected' : ''}>近 ${d} 天</option>`).join('')}
      </select>
    </label>
    <label style="font-size:12px;color:var(--muted)">粒度
      <select data-ufield="granularity">
        <option value="day"${f.granularity === 'day' ? ' selected' : ''}>按天</option>
        <option value="hour"${f.granularity === 'hour' ? ' selected' : ''}>按小时</option>
      </select>
    </label>
    <label style="font-size:12px;color:var(--muted)">状态
      <select data-ufield="status">
        ${['', 'success', 'failed', 'cancelled'].map((s) => `<option value="${s}"${f.status === s ? ' selected' : ''}>${s || '全部'}</option>`).join('')}
      </select>
    </label>
    <label style="font-size:12px;color:var(--muted)">供应商
      <input data-ufield="provider" value="${escapeHtml(f.provider)}" placeholder="全部" style="width:110px" />
    </label>
    <label style="font-size:12px;color:var(--muted)">模型
      <input data-ufield="model" value="${escapeHtml(f.model)}" placeholder="全部" style="width:140px" />
    </label>
    <span style="flex:1"></span>
    <button class="btn btn-ghost" data-act="usage-export">导出 CSV</button>
  </div>`
}

const usageHtml = () => {
  if (!state.usage) return '<div class="card">正在加载用量数据…</div>'
  const { totals, byModel, byUser, timeline } = state.usage
  const requests = Number(totals.requests || 0)
  const card = (label, value) =>
    `<div class="card" style="padding:14px 16px;margin:0">
      <div style="color:var(--muted);font-size:12px">${label}</div>
      <div style="font-size:20px;font-weight:700;margin-top:4px">${value}</div>
    </div>`
  const successRate = fmtPct(Number(totals.success_requests || 0), requests)
  const chart = lineChart(timeline, [
    { key: 'input_tokens', label: '输入', color: '#4d6bfe' },
    { key: 'cached_input_tokens', label: '缓存读', color: '#7ea6ff' },
    { key: 'output_tokens', label: '输出', color: '#1f9d63' },
    { key: 'reasoning_tokens', label: '推理', color: '#d97706' },
  ])
  const creditChart = lineChart(timeline, [{ key: 'billed_credits', label: '积分', color: '#4d6bfe' }], { height: 120 })
  const modelRows = byModel.map((row) =>
    `<tr><td>${escapeHtml(row.provider)}</td><td>${escapeHtml(row.model)}</td>
     <td>${fmtNum(row.requests)}</td><td>${fmtNum(row.input_tokens)}</td>
     <td>${fmtNum(row.cached_input_tokens)}</td><td>${fmtNum(row.output_tokens)}</td>
     <td>${fmtNum(row.reasoning_tokens)}</td><td>${fmtNum(row.billed_credits)}</td></tr>`
  ).join('')
  const userRows = byUser.map((row) =>
    `<tr><td>${escapeHtml(row.userid)}</td><td>${fmtNum(row.requests)}</td>
     <td>${fmtNum(row.input_tokens)}</td><td>${fmtNum(row.output_tokens)}</td>
     <td>${fmtNum(row.billed_credits)}</td></tr>`
  ).join('')
  return `
    ${usageFilterBar()}
    <section class="section-block">
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px">
        ${card('请求总数', fmtNum(requests))}
        ${card('成功率', successRate)}
        ${card('失败 / 取消', `${fmtNum(totals.failed_requests)} / ${fmtNum(totals.cancelled_requests)}`)}
        ${card('输入 Token', fmtNum(totals.input_tokens))}
        ${card('缓存读 Token', fmtNum(totals.cached_input_tokens))}
        ${card('输出 Token', fmtNum(totals.output_tokens))}
        ${card('推理 Token', fmtNum(totals.reasoning_tokens))}
        ${card('积分消耗', fmtNum(totals.billed_credits))}
      </div>
    </section>
    <section class="section-block">
      <div class="section-block-head"><h2>Token 趋势</h2></div>
      <div class="card">${chart}</div>
    </section>
    <section class="section-block">
      <div class="section-block-head"><h2>积分趋势</h2></div>
      <div class="card">${creditChart}</div>
    </section>
    <section class="section-block">
      <div class="section-block-head"><h2>按模型消耗</h2></div>
      <div class="card" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr><th>供应商</th><th>模型</th><th>请求</th><th>输入</th><th>缓存读</th><th>输出</th><th>推理</th><th>积分</th></tr></thead>
        <tbody>${modelRows || '<tr><td colspan="8" style="color:var(--muted)">暂无记录</td></tr>'}</tbody>
      </table></div>
    </section>
    <section class="section-block">
      <div class="section-block-head"><h2>按用户消耗</h2></div>
      <div class="card" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr><th>账号</th><th>请求</th><th>输入</th><th>输出</th><th>积分</th></tr></thead>
        <tbody>${userRows || '<tr><td colspan="5" style="color:var(--muted)">暂无记录</td></tr>'}</tbody>
      </table></div>
    </section>`
}

const usageQuery = () => {
  const f = state.usageFilter
  const params = new URLSearchParams()
  params.set('days', String(f.days))
  if (f.granularity) params.set('granularity', f.granularity)
  if (f.provider) params.set('provider', f.provider)
  if (f.model) params.set('model', f.model)
  if (f.status) params.set('status', f.status)
  return params.toString()
}

const loadUsage = async () => {
  try {
    const query = usageQuery()
    const [overview, timeline] = await Promise.all([
      api(`/billing/overview?${query}`, { method: 'GET' }),
      api(`/billing/timeline?${query}`, { method: 'GET' }),
    ])
    state.usage = { ...overview, timeline: timeline.timeline }
    if (state.tab === 'usage') render()
  } catch (error) {
    state.usage = null
    toast(error.message, true)
  }
}

const exportUsage = async () => {
  try {
    const data = await api(`/billing/export?${usageQuery()}`, { method: 'GET' })
    const events = data.events || []
    if (!events.length) return toast('没有可导出的记录')
    const cols = ['started_at', 'finished_at', 'provider', 'model', 'user_id', 'status', 'usage_status',
      'input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_tokens', 'billed_credits', 'latency_ms']
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const csv = [cols.join(','), ...events.map((row) => cols.map((c) => esc(row[c])).join(','))].join('\n')
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `usage-${new Date().toISOString().slice(0, 10)}.csv`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 10000)
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------- 套餐 ---------------- */

const plansHtml = () => {
  if (!state.plans) return '<div class="card">正在加载套餐…</div>'
  const rows = state.plans.map((plan) => `
    <div class="card" data-pid="${escapeHtml(plan.id)}">
      <div class="card-head">
        <span class="brand-mark">◈</span>
        <input class="card-title-input" data-pfield="name" value="${escapeHtml(plan.name)}" />
        <span class="tag">${escapeHtml(plan.id)}</span>
        <span class="tag ${plan.enabled ? 'ok' : ''}">${plan.enabled ? '启用' : '停用'}</span>
      </div>
      <div class="field-row">
        <div class="field"><label>月度额度</label><input type="number" data-pfield="monthly_credits" value="${plan.monthly_credits}" /></div>
        <div class="field"><label>每日额度（0 为不限）</label><input type="number" data-pfield="daily_credits" value="${plan.daily_credits}" /></div>
        <div class="field"><label>最大并发</label><input type="number" data-pfield="max_concurrent_requests" value="${plan.max_concurrent_requests}" /></div>
        <div class="field"><label>最大输出 Token</label><input type="number" data-pfield="max_output_tokens" value="${plan.max_output_tokens}" /></div>
      </div>
      <div class="card-actions">
        <button class="btn btn-primary" data-act="save-plan">保存</button>
      </div>
    </div>`).join('')
  return `<section class="section-block">
    <div class="section-block-head"><h2>套餐</h2><button class="btn btn-ghost" data-act="add-plan">＋ 新建套餐</button></div>
    <p class="section-desc">日额度为 0 表示不限制每日用量；月度额度按自然月重置。</p>
    ${state.planDraft ? planDraftHtml() : ''}
    ${rows || '<div class="card">还没有套餐</div>'}
  </section>`
}

const planDraftHtml = () => `<div class="card focus" data-pid="__new__">
  <div class="card-head"><span class="brand-mark">＋</span>
    <input class="card-title-input" data-pfield="id" placeholder="套餐 ID（字母数字）" value="${escapeHtml(state.planDraft.id || '')}" />
    <input class="card-title-input" data-pfield="name" placeholder="套餐名称" value="${escapeHtml(state.planDraft.name || '')}" />
    <button class="btn btn-danger" data-act="cancel-plan">取消</button>
  </div>
  <div class="field-row">
    <div class="field"><label>月度额度</label><input type="number" data-pfield="monthly_credits" value="0" /></div>
    <div class="field"><label>每日额度</label><input type="number" data-pfield="daily_credits" value="0" /></div>
    <div class="field"><label>最大并发</label><input type="number" data-pfield="max_concurrent_requests" value="2" /></div>
    <div class="field"><label>最大输出 Token</label><input type="number" data-pfield="max_output_tokens" value="4096" /></div>
  </div>
  <div class="card-actions"><button class="btn btn-primary" data-act="save-plan">创建</button></div>
</div>`

const readPlanCard = (card) => {
  const val = (name) => card.querySelector(`[data-pfield="${name}"]`)?.value?.trim() ?? ''
  return {
    id: val('id'),
    name: val('name'),
    monthly_credits: Number(val('monthly_credits')),
    daily_credits: Number(val('daily_credits')),
    max_concurrent_requests: Number(val('max_concurrent_requests')),
    max_output_tokens: Number(val('max_output_tokens')),
  }
}

const loadPlans = async () => {
  try {
    const data = await api('/billing/plans', { method: 'GET' })
    state.plans = data.plans || []
    if (state.tab === 'plans') render()
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------- 上架与路由 ---------------- */

const groupOptions = () =>
  (state.groups || [])
    .map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}（${escapeHtml(PROVIDER_LABEL[g.provider] || g.provider)}）</option>`)
    .join('')

const candidateRowHtml = (candidate = {}) => `<div class="route-candidate" data-cand>
  <select data-cfield="groupId">${groupOptions()}</select>
  <input data-cfield="model" placeholder="上游模型 id" value="${escapeHtml(candidate.model || '')}" spellcheck="false" />
  <input data-cfield="priority" type="number" placeholder="优先级" value="${candidate.priority ?? ''}" />
  <button class="icon-btn" data-act="remove-candidate" aria-label="移除">✕</button>
</div>`

const publishedHtml = () => {
  if (!state.published) return '<div class="card">正在加载上架模型…</div>'
  const list = state.published || []
  const cards = list.map((item) => {
    const cands = item.candidates
      .map((c) => {
        const group = (state.groups || []).find((g) => g.id === c.groupId)
        return `<div class="route-line">
          <span class="route-pri">${c.priority ?? '·'}</span>
          <span class="route-group">${escapeHtml(group?.name || c.groupId)}</span>
          <span class="route-arrow">→</span>
          <span class="route-model">${escapeHtml(c.model)}</span>
        </div>`
      })
      .join('')
    return `<div class="card" data-pub="${escapeHtml(item.id)}">
      <div class="card-head">
        <span class="brand-mark">⇄</span>
        <strong style="flex:1">${escapeHtml(item.displayName || item.id)}</strong>
        <span class="tag">${escapeHtml(item.id)}</span>
        <span class="tag ${item.enabled ? 'ok' : ''}">${item.enabled ? '上架中' : '已停用'}</span>
        <button class="btn btn-danger" data-act="delete-published">删除</button>
      </div>
      <div class="field-row">
        <div class="field"><label>公开模型 id</label><input data-pfield="id" value="${escapeHtml(item.id)}" spellcheck="false" /></div>
        <div class="field"><label>展示名称</label><input data-pfield="displayName" value="${escapeHtml(item.displayName || '')}" /></div>
      </div>
      <div class="route-list">
        <div class="route-list-head">候选（自上而下按优先级尝试，失败自动切换）</div>
        ${cands || '<div class="model-empty">还没有候选</div>'}
      </div>
      <div class="card-actions"><button class="btn btn-primary" data-act="save-published">保存</button></div>
    </div>`
  }).join('')

  const draft = state.publishedDraft
    ? `<div class="card focus" data-pub="__new__">
        <div class="card-head"><span class="brand-mark">＋</span><strong>新建上架模型</strong>
          <button class="icon-btn" data-act="cancel-published">✕</button></div>
        <div class="field-row">
          <div class="field"><label>公开模型 id（对外唯一）</label><input data-pfield="id" placeholder="例如 gemini-4" spellcheck="false" /></div>
          <div class="field"><label>展示名称</label><input data-pfield="displayName" placeholder="例如 Gemini 4" /></div>
        </div>
        <div class="route-list" data-cands>
          <div class="route-list-head">候选供应商模型</div>
          ${candidateRowHtml()}
        </div>
        <div class="card-actions">
          <button class="btn btn-ghost" data-act="add-candidate">＋ 加一个候选</button>
          <button class="btn btn-primary" data-act="save-published">创建</button>
        </div>
        <p class="section-desc" style="margin:10px 0 0">用户只看到一个模型；请求失败时按顺序切换到下一个候选。回复以首个成功候选为准。</p>
      </div>`
    : ''

  return `<section class="section-block">
    <div class="section-block-head"><h2>上架模型</h2><button class="btn btn-ghost" data-act="add-published">＋ 新建上架模型</button></div>
    <p class="section-desc">配置了上架模型后，聊天页只展示这些模型；未配置时回退到各分组内已上架的模型。</p>
    ${draft}
    ${cards || (draft ? '' : '<div class="card"><p class="model-empty" style="margin:0">还没有上架模型路由。</p></div>')}
  </section>`
}

const readPublishedCard = (card) => {
  const val = (name) => card.querySelector(`[data-pfield="${name}"]`)?.value?.trim() ?? ''
  const candidates = [...card.querySelectorAll('[data-cand]')]
    .map((row) => {
      const groupId = row.querySelector('[data-cfield="groupId"]')?.value || ''
      const model = row.querySelector('[data-cfield="model"]')?.value?.trim() || ''
      const priorityRaw = row.querySelector('[data-cfield="priority"]')?.value?.trim() || ''
      return { groupId, model, priority: priorityRaw === '' ? undefined : Number(priorityRaw) }
    })
    .filter((c) => c.groupId && c.model)
  return { id: val('id'), displayName: val('displayName'), candidates }
}

const loadPublished = async () => {
  try {
    const data = await api('/published', { method: 'GET' })
    state.published = data.publishedModels || []
    if (state.tab === 'published') render()
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------- 模型倍率 ---------------- */

const multipliersHtml = () => {
  if (!state.multipliers) return '<div class="card">正在加载倍率…</div>'
  const rows = state.multipliers.map((m) => `
    <div class="model-row" data-mp="${escapeHtml(m.provider)}|${escapeHtml(m.model)}">
      <span class="model-id">${escapeHtml(m.provider)} / ${escapeHtml(m.model)}</span>
      <input class="model-name-input" type="number" step="0.01" data-mf="input_multiplier" value="${m.input_multiplier}" title="输入倍率" />
      <input class="model-name-input" type="number" step="0.01" data-mf="cached_input_multiplier" value="${m.cached_input_multiplier}" title="缓存倍率" />
      <input class="model-name-input" type="number" step="0.01" data-mf="output_multiplier" value="${m.output_multiplier}" title="输出倍率" />
      <input class="model-name-input" type="number" step="1" data-mf="minimum_charge" value="${m.minimum_charge}" title="最低收费" />
      <button class="switch" data-act="toggle-multiplier" role="switch" aria-checked="${m.enabled ? 'true' : 'false'}" aria-label="启用倍率"></button>
      <button class="btn btn-ghost" data-act="save-multiplier">保存</button>
    </div>`).join('')
  return `<section class="section-block">
    <div class="section-block-head"><h2>倍率</h2><button class="btn btn-ghost" data-act="add-multiplier">＋ 新增模型倍率</button></div>
    <p class="section-desc">表头：输入倍率 / 缓存倍率 / 输出倍率 / 最低收费。积分 = 未缓存输入×输入 + 缓存×缓存 + 输出×输出（向上取整，最低收费兜底）。</p>
    ${state.multiplierDraft ? multiplierDraftHtml() : ''}
    <div class="card">
      ${state.multipliers.length
        ? `<div class="model-row" style="color:var(--muted);font-size:12px"><span class="model-id">供应商 / 模型</span><span style="width:150px">输入</span><span style="width:150px">缓存</span><span style="width:150px">输出</span><span style="width:150px">最低</span><span style="width:38px"></span><span style="width:60px"></span></div>${rows}`
        : '<div class="model-empty">还没有倍率配置，未配置时按 1 / 0.5 / 1 计费</div>'}
    </div>
  </section>`
}

const multiplierDraftHtml = () => `<div class="card focus" data-mp="__new__">
  <div class="card-head"><span class="brand-mark">＋</span>
    <input class="card-title-input" data-mf="provider" placeholder="供应商，例如 openai" value="${escapeHtml(state.multiplierDraft.provider || '')}" />
    <input class="card-title-input" data-mf="model" placeholder="模型 ID" value="${escapeHtml(state.multiplierDraft.model || '')}" />
    <button class="btn btn-danger" data-act="cancel-multiplier">取消</button>
  </div>
  <div class="field-row">
    <div class="field"><label>输入倍率</label><input type="number" step="0.01" data-mf="input_multiplier" value="1" /></div>
    <div class="field"><label>缓存倍率</label><input type="number" step="0.01" data-mf="cached_input_multiplier" value="0.5" /></div>
    <div class="field"><label>输出倍率</label><input type="number" step="0.01" data-mf="output_multiplier" value="1" /></div>
    <div class="field"><label>最低收费</label><input type="number" step="1" data-mf="minimum_charge" value="0" /></div>
  </div>
  <div class="card-actions"><button class="btn btn-primary" data-act="save-multiplier">创建</button></div>
</div>`

const loadMultipliers = async () => {
  try {
    const data = await api('/billing/model-multipliers', { method: 'GET' })
    state.multipliers = data.multipliers || []
    if (state.tab === 'multipliers') render()
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------- 用户与额度 ---------------- */

const usersHtml = () => {
  if (!state.users) return '<div class="card">正在加载用户…</div>'
  const rows = state.users.map((u) => `
    <tr data-uid="${escapeHtml(u.id)}">
      <td>${escapeHtml(u.userid)}</td>
      <td>${escapeHtml(u.role)}</td>
      <td><span class="pill ${u.status === 'active' ? 'ok' : ''}" style="font-size:11px">${u.status === 'active' ? '正常' : '禁用'}</span></td>
      <td>${escapeHtml(u.plan_id || '—')}</td>
      <td>${fmtNum(u.credits_remaining)}</td>
      <td>${fmtNum(u.daily_credits_remaining)}</td>
      <td style="white-space:nowrap">
        <button class="btn btn-ghost" data-act="edit-user">额度/套餐</button>
        <button class="btn btn-danger" data-act="toggle-user">${u.status === 'active' ? '禁用' : '启用'}</button>
      </td>
    </tr>`).join('')
  const planOptions = (state.plans || []).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')
  return `<section class="section-block">
    <div class="section-block-head"><h2>用户</h2><button class="btn btn-ghost" data-act="refresh-users">刷新</button></div>
    ${state.userDraft ? `<div class="card focus" data-uid="${escapeHtml(state.userDraft.id)}">
      <div class="card-head"><span class="brand-mark">◇</span><strong>${escapeHtml(state.userDraft.userid || '')}</strong>
        <button class="icon-btn" data-act="cancel-user">✕</button></div>
      <div class="field-row">
        <div class="field"><label>套餐</label><select data-xfield="planId"><option value="">保持不变</option>${planOptions}</select></div>
        <div class="field"><label>增加额度（负数为扣减）</label><input type="number" data-xfield="addCredits" value="0" /></div>
        <div class="field"><label>直接设为额度</label><input type="number" data-xfield="setCredits" placeholder="留空则忽略" /></div>
      </div>
      <div class="card-actions"><button class="btn btn-primary" data-act="save-user">保存</button></div>
    </div>` : ''}
    <div class="card" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr><th>账号</th><th>角色</th><th>状态</th><th>套餐</th><th>剩余额度</th><th>今日额度</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7" style="color:var(--muted)">暂无用户</td></tr>'}</tbody>
    </table></div>
  </section>`
}

const loadUsers = async () => {
  try {
    const [data] = await Promise.all([
      api('/billing/users', { method: 'GET' }),
      state.plans ? Promise.resolve() : loadPlans(),
    ])
    state.users = data.users || []
    if (state.tab === 'users') render()
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------- 审计 ---------------- */

const auditHtml = () => {
  if (!state.audit) return '<div class="card">正在加载审计记录…</div>'
  const entries = state.audit.entries || []
  const adjustments = state.audit.adjustments || []
  const entryRows = entries.map((e) => `<tr>
    <td>${escapeHtml(e.created_at)}</td><td>${escapeHtml(e.actor)}</td>
    <td>${escapeHtml(e.action)}</td><td>${escapeHtml(e.target || '—')}</td>
    <td style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(e.detail_json || '')}">${escapeHtml(e.detail_json || '')}</td>
  </tr>`).join('')
  const adjRows = adjustments.map((a) => `<tr>
    <td>${escapeHtml(a.created_at)}</td><td>${escapeHtml(a.userid || a.user_id)}</td>
    <td>${fmtNum(a.amount)}</td><td>${escapeHtml(a.reason)}</td>
  </tr>`).join('')
  return `<section class="section-block">
    <div class="section-block-head"><h2>额度调整</h2></div>
    <div class="card" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr><th>时间</th><th>账号</th><th>增减</th><th>原因</th></tr></thead>
      <tbody>${adjRows || '<tr><td colspan="4" style="color:var(--muted)">暂无记录</td></tr>'}</tbody>
    </table></div>
  </section>
  <section class="section-block">
    <div class="section-block-head"><h2>管理操作</h2></div>
    <div class="card" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>详情</th></tr></thead>
      <tbody>${entryRows || '<tr><td colspan="5" style="color:var(--muted)">暂无记录</td></tr>'}</tbody>
    </table></div>
  </section>`
}

const loadAudit = async () => {
  try {
    const [entries, adjustments] = await Promise.all([
      api('/billing/audit?limit=100', { method: 'GET' }),
      api('/billing/adjustments', { method: 'GET' }),
    ])
    state.audit = { entries: entries.entries || [], adjustments: adjustments.adjustments || [] }
    if (state.tab === 'audit') render()
  } catch (error) {
    toast(error.message, true)
  }
}


const refresh = async () => {
  const config = await api('/config', { method: 'GET' })
  state.groups = config.groups || []
  state.presets = config.presets || []
  state.capabilities = config.capabilities || {}
  state.searchFallback = config.searchFallback === true
  showAdmin()
  render()
}

const findGroup = (gid) => state.groups.find((group) => group.id === gid)

/** 读取某张卡片里被编辑过的字段 */
const readCard = (card) => {
  const field = (name) => card.querySelector(`[data-field="${name}"]`)
  const value = (name) => (field(name) ? field(name).value.trim() : undefined)
  const rpmRaw = value('rpm')
  return {
    name: value('name'),
    provider: value('provider'),
    baseUrl: value('baseUrl'),
    apiKey: value('apiKey'),
    rpm: rpmRaw ? Number(rpmRaw) : undefined,
  }
}

/** 保存单个模型行里被改过的展示名 */
const saveModelNames = async (group, card) => {
  const rows = card.querySelectorAll('.model-row')
  for (const row of rows) {
    const mid = row.dataset.mid
    const input = row.querySelector('[data-mfield="displayName"]')
    if (!input) continue
    const model = group.models.find((m) => m.id === mid)
    const next = input.value.trim()
    if (model && next !== (model.displayName || '')) {
      await api(`/groups/${group.id}/models`, {
        method: 'POST',
        body: JSON.stringify({ action: 'rename', id: mid, displayName: next }),
      })
    }
  }
}

$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault()
  const value = $('#loginPassword').value.trim()
  if (!value) return
  password = value
  try {
    await refresh()
    sessionStorage.setItem(ADMIN_KEY, password)
    localStorage.setItem(ADMIN_KEY, password)
  } catch (error) {
    password = ''
    showLogin(error.message)
  }
})

$('#logoutBtn').addEventListener('click', () => {
  password = ''
  sessionStorage.removeItem(ADMIN_KEY)
  localStorage.removeItem(ADMIN_KEY)
  showLogin()
})

document.addEventListener('click', async (event) => {
  const navItem = event.target.closest('[data-tab]')
  if (navItem) {
    state.tab = navItem.dataset.tab
    state.presetDraft = null
    state.draftGroup = null
    render()
    return
  }

  // 复选框的勾选由 change 监听处理，避免与点击动作冲突
  if (event.target.closest('input[type="checkbox"]')) return
  const trigger = event.target.closest('[data-act]')
  if (!trigger) return
  const act = trigger.dataset.act
  const card = trigger.closest('.card[data-gid]')

  try {
    if (act === 'use-preset') {
      state.presetDraft = { provider: trigger.dataset.provider }
      state.draftGroup = null
      render()
      const input = $('#presetKey')
      if (input) input.focus()
      return
    }
    if (act === 'cancel-preset') {
      state.presetDraft = null
      render()
      return
    }
    if (act === 'connect-preset') {
      const provider = trigger.closest('.preset-form').dataset.provider
      const input = $('#presetKey')
      const apiKey = input.value.trim()
      if (!apiKey) return toast('请先粘贴 API Key', true)
      const original = trigger.textContent
      trigger.disabled = true
      trigger.textContent = provider === 'google' ? '获取模型中…' : '接入中…'
      try {
        const result = await api('/presets', {
          method: 'POST',
          body: JSON.stringify({ provider, apiKey }),
        })
        const count = result?.group?.models?.length ?? 0
        toast(provider === 'google' ? `已接入，获取到 ${count} 个模型` : '已接入')
        state.presetDraft = null
        await refresh()
      } finally {
        trigger.disabled = false
        trigger.textContent = original
      }
      return
    }
    if (act === 'toggle-fallback') {
      const next = trigger.getAttribute('aria-checked') !== 'true'
      await api('/settings', { method: 'POST', body: JSON.stringify({ searchFallback: next }) })
      state.searchFallback = next
      trigger.setAttribute('aria-checked', String(next))
      rerenderCapabilities()
      toast('已保存')
      return
    }
    if (act === 'add-group') {
      state.draftGroup = { name: '', provider: 'openai', baseUrl: '' }
      state.presetDraft = null
      render()
      const input = $('.card.focus [data-field="name"]')
      if (input) input.focus()
      return
    }
    if (act === 'cancel-draft') {
      state.draftGroup = null
      render()
      return
    }
    if (act === 'save-draft') {
      const draft = $('.card.focus')
      const data = readCard(draft)
      if (!data.name) return toast('请填写分组名称', true)
      if (!data.baseUrl) return toast('请填写请求 URL', true)
      if (!data.apiKey) return toast('请填写 API Key', true)
      trigger.disabled = true
      trigger.textContent = '保存中…'
      try {
        const body = JSON.stringify({
          name: data.name,
          provider: data.provider || 'openai',
          baseUrl: data.baseUrl,
          apiKey: data.apiKey,
          rpm: data.rpm,
        })
        // google 走预设：自动获取模型
        const result =
          data.provider === 'google'
            ? await api('/presets', { method: 'POST', body: JSON.stringify({ provider: 'google', apiKey: data.apiKey, name: data.name }) })
            : await api('/groups', { method: 'POST', body })
        toast('已保存')
        state.draftGroup = null
        await refresh()
        const gid = result?.group?.id
        if (gid && data.provider !== 'google') {
          try {
            await api('/sync', { method: 'POST', body: JSON.stringify({ groupId: gid }) })
            await refresh()
          } catch {
            /* 同步失败不阻断保存 */
          }
        }
      } finally {
        trigger.disabled = false
        trigger.textContent = '保存并获取模型'
      }
      return
    }
    if (act === 'save-group') {
      const group = findGroup(card.dataset.gid)
      if (!group) return
      const data = readCard(card)
      trigger.disabled = true
      const original = trigger.textContent
      trigger.textContent = '保存中…'
      try {
        await api(`/groups/${group.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: data.name,
            baseUrl: data.baseUrl,
            provider: data.provider || group.provider,
            apiKey: data.apiKey || undefined,
            rpm: data.rpm ?? 0,
          }),
        })
        await saveModelNames(group, card)
        toast('已保存')
        await refresh()
      } finally {
        trigger.disabled = false
        trigger.textContent = original
      }
      return
    }
    if (act === 'delete-group') {
      const group = findGroup(card.dataset.gid)
      if (!group) return
      if (!confirm(`确定删除分组「${group.name}」？`)) return
      await api(`/groups/${group.id}`, { method: 'DELETE' })
      toast('已删除')
      await refresh()
      return
    }
    if (act === 'sync') {
      const group = findGroup(card.dataset.gid)
      if (!group) return
      const original = trigger.textContent
      trigger.disabled = true
      trigger.textContent = '同步中…'
      try {
        const result = await api('/sync', { method: 'POST', body: JSON.stringify({ groupId: group.id }) })
        toast(`已同步 ${result.models.length} 个模型`)
        await refresh()
      } finally {
        trigger.disabled = false
        trigger.textContent = original
      }
      return
    }
    if (act === 'toggle-model') {
      const group = findGroup(card.dataset.gid)
      const row = trigger.closest('.model-row')
      const mid = row.dataset.mid
      const model = group.models.find((m) => m.id === mid)
      const next = model.enabled === false
      await api(`/groups/${group.id}/models`, {
        method: 'POST',
        body: JSON.stringify({ action: 'toggle', id: mid, enabled: next }),
      })
      await refresh()
      return
    }
    if (act === 'remove-model') {
      const group = findGroup(card.dataset.gid)
      const row = trigger.closest('.model-row')
      const mid = row.dataset.mid
      await api(`/groups/${group.id}/models`, {
        method: 'POST',
        body: JSON.stringify({ action: 'remove', id: mid }),
      })
      await refresh()
      return
    }
    if (act === 'add-model-id' || act === 'add-model') {
      const group = findGroup(card.dataset.gid)
      let mid
      if (act === 'add-model-id') mid = trigger.dataset.id
      else {
        const input = card.querySelector('[data-add-input]')
        mid = input ? input.value.trim() : ''
      }
      if (!mid) return
      await api(`/groups/${group.id}/models`, {
        method: 'POST',
        body: JSON.stringify({ action: 'add', id: mid }),
      })
      await refresh()
      return
    }
    if (act === 'pool-add-all') {
      const group = findGroup(card.dataset.gid)
      const models = Array.isArray(group.models) ? group.models : []
      const available = Array.isArray(group.available) ? group.available : []
      const ids = available.filter((id) => !models.some((m) => m.id === id))
      if (!ids.length) return
      await api(`/groups/${group.id}/models`, {
        method: 'POST',
        body: JSON.stringify({ action: 'add', ids }),
      })
      toast(`已加入 ${ids.length} 个模型（未上架）`)
      await refresh()
      return
    }
    if (act === 'batch-enable' || act === 'batch-disable') {
      const group = findGroup(card.dataset.gid)
      const ids = [...(state.pickedModels[group.id] || [])]
      if (!ids.length) return
      await api(`/groups/${group.id}/models`, {
        method: 'POST',
        body: JSON.stringify({ action: 'set-enabled', ids, enabled: act === 'batch-enable' }),
      })
      toast(act === 'batch-enable' ? '已批量上架' : '已批量下架')
      state.pickedModels[group.id] = new Set()
      await refresh()
      return
    }
    if (act === 'batch-remove') {
      const group = findGroup(card.dataset.gid)
      const ids = [...(state.pickedModels[group.id] || [])]
      if (!ids.length) return
      if (!confirm(`确定从该分组删除 ${ids.length} 个模型？`)) return
      await api(`/groups/${group.id}/models`, {
        method: 'POST',
        body: JSON.stringify({ action: 'remove', ids }),
      })
      toast('已批量删除')
      state.pickedModels[group.id] = new Set()
      await refresh()
      return
    }

    /* -------- 上架与路由 -------- */
    if (act === 'add-published') {
      state.publishedDraft = true
      render()
      return
    }
    if (act === 'cancel-published') {
      state.publishedDraft = null
      render()
      return
    }
    if (act === 'add-candidate') {
      const cardEl = trigger.closest('.card[data-pub]')
      const list = cardEl.querySelector('[data-cands]')
      if (list) list.insertAdjacentHTML('beforeend', candidateRowHtml())
      return
    }
    if (act === 'remove-candidate') {
      const row = trigger.closest('[data-cand]')
      const list = row?.parentElement
      if (row && list && list.querySelectorAll('[data-cand]').length > 1) row.remove()
      return
    }
    if (act === 'save-published') {
      const cardEl = trigger.closest('.card[data-pub]')
      const data = readPublishedCard(cardEl)
      if (!data.id) return toast('需要公开模型 id', true)
      if (!data.candidates.length) return toast('至少需要一个候选', true)
      trigger.disabled = true
      try {
        await api('/published', { method: 'POST', body: JSON.stringify(data) })
        toast('已保存')
        state.publishedDraft = null
        state.published = null
        await loadPublished()
      } finally {
        trigger.disabled = false
      }
      return
    }
    if (act === 'delete-published') {
      const cardEl = trigger.closest('.card[data-pub]')
      const id = cardEl.dataset.pub
      if (id === '__new__') {
        state.publishedDraft = null
        render()
        return
      }
      if (!confirm(`确定删除上架模型 ${id}？`)) return
      await api(`/published/${encodeURIComponent(id)}`, { method: 'DELETE' })
      toast('已删除')
      state.published = null
      await loadPublished()
      return
    }

    /* -------- 用量筛选 / 导出 -------- */
    if (act === 'usage-export') {
      await exportUsage()
      return
    }

    /* -------- 套餐 -------- */
    if (act === 'add-plan') {
      state.planDraft = { id: '', name: '' }
      render()
      return
    }
    if (act === 'cancel-plan') {
      state.planDraft = null
      render()
      return
    }
    if (act === 'save-plan') {
      const cardEl = trigger.closest('.card[data-pid]')
      const data = readPlanCard(cardEl)
      if (!data.id || !data.name) return toast('需要套餐 ID 和名称', true)
      trigger.disabled = true
      try {
        await api('/billing/plans', { method: 'POST', body: JSON.stringify(data) })
        toast('已保存')
        state.planDraft = null
        state.plans = null
        await loadPlans()
      } finally {
        trigger.disabled = false
      }
      return
    }

    /* -------- 倍率 -------- */
    if (act === 'add-multiplier') {
      state.multiplierDraft = { provider: '', model: '' }
      render()
      return
    }
    if (act === 'cancel-multiplier') {
      state.multiplierDraft = null
      render()
      return
    }
    if (act === 'save-multiplier') {
      const cardEl = trigger.closest('.card[data-mp], .model-row[data-mp]')
      const mp = cardEl.dataset.mp
      const field = (name) => cardEl.querySelector(`[data-mf="${name}"]`)?.value?.trim() ?? ''
      const isNew = mp === '__new__'
      const [provider, model] = isNew ? [field('provider'), field('model')] : mp.split('|')
      if (!provider || !model) return toast('需要供应商和模型', true)
      trigger.disabled = true
      try {
        await api('/billing/model-multipliers', {
          method: 'POST',
          body: JSON.stringify({
            provider,
            model,
            input_multiplier: Number(field('input_multiplier')),
            cached_input_multiplier: Number(field('cached_input_multiplier')),
            output_multiplier: Number(field('output_multiplier')),
            minimum_charge: Number(field('minimum_charge')),
          }),
        })
        toast('已保存')
        state.multiplierDraft = null
        state.multipliers = null
        await loadMultipliers()
      } finally {
        trigger.disabled = false
      }
      return
    }
    if (act === 'toggle-multiplier') {
      const row = trigger.closest('.model-row[data-mp]')
      const [provider, model] = row.dataset.mp.split('|')
      const next = trigger.getAttribute('aria-checked') !== 'true'
      const field = (name) => row.querySelector(`[data-mf="${name}"]`)?.value?.trim() ?? '0'
      await api('/billing/model-multipliers', {
        method: 'POST',
        body: JSON.stringify({
          provider,
          model,
          input_multiplier: Number(field('input_multiplier')),
          cached_input_multiplier: Number(field('cached_input_multiplier')),
          output_multiplier: Number(field('output_multiplier')),
          minimum_charge: Number(field('minimum_charge')),
          enabled: next,
        }),
      })
      state.multipliers = null
      await loadMultipliers()
      return
    }

    /* -------- 用户 -------- */
    if (act === 'refresh-users') {
      state.users = null
      await loadUsers()
      return
    }
    if (act === 'edit-user') {
      const row = trigger.closest('tr[data-uid]')
      const user = (state.users || []).find((u) => u.id === row.dataset.uid)
      state.userDraft = { id: row.dataset.uid, userid: user?.userid || '' }
      render()
      return
    }
    if (act === 'cancel-user') {
      state.userDraft = null
      render()
      return
    }
    if (act === 'save-user') {
      const cardEl = trigger.closest('.card[data-uid]')
      const uid = cardEl.dataset.uid
      const val = (name) => cardEl.querySelector(`[data-xfield="${name}"]`)?.value?.trim() ?? ''
      const payload = {}
      if (val('planId')) payload.planId = val('planId')
      if (val('addCredits') !== '' && Number(val('addCredits')) !== 0) payload.addCredits = Number(val('addCredits'))
      if (val('setCredits') !== '') payload.setCredits = Number(val('setCredits'))
      if (!Object.keys(payload).length) return toast('没有需要保存的改动', true)
      trigger.disabled = true
      try {
        await api(`/billing/users/${uid}`, { method: 'POST', body: JSON.stringify(payload) })
        toast('已保存')
        state.userDraft = null
        state.users = null
        await loadUsers()
      } finally {
        trigger.disabled = false
      }
      return
    }
    if (act === 'toggle-user') {
      const row = trigger.closest('tr[data-uid]')
      const user = (state.users || []).find((u) => u.id === row.dataset.uid)
      if (!user) return
      const next = user.status === 'active' ? 'disabled' : 'active'
      if (!confirm(`确定将 ${user.userid} ${next === 'disabled' ? '禁用' : '启用'}？`)) return
      await api(`/billing/users/${user.id}`, { method: 'POST', body: JSON.stringify({ status: next }) })
      toast('已更新')
      state.users = null
      await loadUsers()
      return
    }
  } catch (error) {
    toast(error.message, true)
    // 出错时复原按钮（部分分支在前面改过文案）
    if (trigger && 'disabled' in trigger) trigger.disabled = false
  }
})

/** 仅刷新能力状态卡片，避免整页重排打断输入 */
const rerenderCapabilities = () => {
  const body = $('#admBody')
  const first = body.querySelector('.section-block')
  if (!first) return
  const wrapper = document.createElement('div')
  wrapper.innerHTML = capabilitiesHtml()
  first.replaceWith(wrapper.firstElementChild)
}

// 自定义分组：切换供应商时预填 URL
document.addEventListener('change', (event) => {
  const select = event.target.closest('.card.focus [data-field="provider"]')
  if (!select) return
  const base = PRESET_BASE[select.value] || ''
  const url = $('.card.focus [data-field="baseUrl"]')
  if (url && base) url.value = base
})

// 用量筛选：变更后重新拉取
document.addEventListener('change', (event) => {
  const field = event.target.closest('[data-ufield]')
  if (!field) return
  state.usageFilter[field.dataset.ufield] = field.value
  state.usage = null
  void loadUsage()
})

// 模型勾选：局部更新选中集合，不整页重排（保留正在编辑的展示名）
document.addEventListener('change', (event) => {
  const target = event.target
  const card = target.closest('.card[data-gid]')
  if (!card) return
  const gid = card.dataset.gid
  const group = findGroup(gid)
  if (!group) return
  const picked = state.pickedModels[gid] || new Set()

  if (target.matches('[data-act="pick-all-models"]')) {
    const models = Array.isArray(group.models) ? group.models : []
    state.pickedModels[gid] = target.checked ? new Set(models.map((m) => m.id)) : new Set()
    rerenderModelSection(card, gid)
    return
  }
  if (target.matches('[data-act="pick-model"]')) {
    const row = target.closest('.model-row')
    const mid = row.dataset.mid
    if (target.checked) picked.add(mid)
    else picked.delete(mid)
    state.pickedModels[gid] = picked
    rerenderModelSection(card, gid)
  }
})

/** 只重建某张分组卡片里的模型区块，避免打断名称输入 */
const rerenderModelSection = (card, gid) => {
  const group = findGroup(gid)
  if (!group) return
  const wrapper = document.createElement('div')
  wrapper.innerHTML = groupCardHtml(group)
  const fresh = wrapper.firstElementChild
  const old = card.querySelector('.model-section')
  const next = fresh.querySelector('.model-section')
  if (old && next) old.replaceWith(next)
  // 同步卡片头部的已上架计数
  const oldStatus = card.querySelector('.card-status')
  const newStatus = fresh.querySelector('.card-status')
  if (oldStatus && newStatus) oldStatus.innerHTML = newStatus.innerHTML
}

/* ---------------- 启动 ---------------- */

if (password) {
  refresh().catch((error) => showLogin(error.message))
} else {
  // 未设置密码的本地环境：直接尝试读取
  api('/config', { method: 'GET' })
    .then(() => refresh())
    .catch((error) => showLogin(error.status === 401 ? null : error.message))
}
