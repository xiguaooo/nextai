import { create } from 'zustand'

/**
 * 站点状态：由 Worker 的 /api/meta 与 /api/models 提供。
 * 站点托管 API Key，前端不持有密钥；聊天模型、联网与语音能力都由这里决定。
 */

export type SiteModel = {
  groupId: string
  groupName: string
  provider: 'openai' | 'deepseek' | 'commandcode' | 'google'
  id: string
  displayName: string
  vision: boolean
  speech: boolean
  search: boolean
}

export type SiteMeta = {
  ok: boolean
  adminRequired: boolean
  accessRequired: boolean
  accountEnabled: boolean
  anonymousChat: boolean
  configured: boolean
  search: { provider: string; available: boolean; fallbackEnabled: boolean }
  speech: { provider: string; available: boolean; reason: string | null }
}

type SiteState = {
  ready: boolean
  error: string | null
  meta: SiteMeta | null
  models: SiteModel[]
  /** 当前选中的模型 id */
  modelId: string | null
}

const MODEL_KEY = 'chat-demo:model'

const readModel = (): string | null => {
  try {
    return localStorage.getItem(MODEL_KEY)
  } catch {
    return null
  }
}

const writeModel = (id: string) => {
  try {
    localStorage.setItem(MODEL_KEY, id)
  } catch {
    // 存储不可用只在本次会话生效
  }
}

export const useSite = create<SiteState>(() => ({
  ready: false,
  error: null,
  meta: null,
  models: [],
  modelId: readModel(),
}))

const pickModel = (models: SiteModel[], preferred: string | null): string | null => {
  if (preferred && models.some((model) => model.id === preferred)) return preferred
  return models[0]?.id ?? null
}

let loading: Promise<void> | null = null

/** 加载站点能力与模型列表；并发调用复用同一个请求。 */
export const loadSite = (): Promise<void> => {
  if (loading) return loading
  loading = (async () => {
    try {
      const [metaResponse, modelsResponse] = await Promise.all([
        fetch('/api/meta'),
        fetch('/api/models'),
      ])
      if (!metaResponse.ok || !modelsResponse.ok) {
        throw new Error('站点接口不可用')
      }
      const meta = (await metaResponse.json()) as SiteMeta
      const { models } = (await modelsResponse.json()) as { models: SiteModel[] }
      const modelId = pickModel(models, useSite.getState().modelId)
      if (modelId) writeModel(modelId)
      useSite.setState({ ready: true, error: null, meta, models, modelId })
    } catch (error) {
      useSite.setState({
        ready: true,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      loading = null
    }
  })()
  return loading
}

export const setModel = (id: string) => {
  writeModel(id)
  useSite.setState({ modelId: id })
}

/** 当前选中的模型；未选择时退回第一个。 */
export const currentModel = (): SiteModel | null => {
  const { models, modelId } = useSite.getState()
  return models.find((model) => model.id === modelId) ?? models[0] ?? null
}

/** 当前模型 id；没有可用模型时为空串（请求会被 Worker 拒绝并给出明确提示）。 */
export const currentModelId = (): string => currentModel()?.id ?? ''

export const speechAvailable = (): boolean => useSite.getState().meta?.speech.available === true
