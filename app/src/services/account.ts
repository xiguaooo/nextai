/**
 * 账号态：同源 Cookie（HttpOnly）为凭证，前端不存取 token。
 * 这里维护 /api/account/session 的内存缓存，供聊天页与设置页展示套餐额度。
 */

import { create } from 'zustand'
import { clientId } from './chat/sync.js'

export type AccountPlan = {
  id: string
  name: string
  monthlyCredits: number
  dailyCredits: number
  creditsRemaining: number
  dailyCreditsRemaining: number
  dailyResetAt: string | null
  monthlyResetAt: string | null
  status: string
}

export type AccountUser = {
  id: string
  userid: string
  role: 'user' | 'admin'
  account?: unknown
}

export type AccountInfo = {
  id: string
  userid: string
  role: 'user' | 'admin'
  plan: AccountPlan | null
}

type AccountState = {
  ready: boolean
  user: AccountInfo | null
  /** 是否允许匿名聊天（由 /api/meta 提供） */
  anonymousAllowed: boolean
}

export const useAccount = create<AccountState>(() => ({
  ready: false,
  user: null,
  anonymousAllowed: false,
}))

const accountHeaders = (json = false): Record<string, string> => ({
  'x-client-id': clientId(),
  ...(json ? { 'content-type': 'application/json' } : {}),
})

const readError = async (response: Response): Promise<string> => {
  try {
    const body = (await response.json()) as { error?: { message?: string } }
    return body.error?.message || `请求失败（${response.status}）`
  } catch {
    return `请求失败（${response.status}）`
  }
}

export const loadAccount = async (): Promise<void> => {
  try {
    const response = await fetch('/api/account/session', { headers: accountHeaders() })
    if (!response.ok) {
      useAccount.setState({ ready: true, user: null })
      return
    }
    const body = (await response.json()) as { account?: AccountInfo | null }
    useAccount.setState({ ready: true, user: body.account ?? null })
  } catch {
    useAccount.setState({ ready: true, user: null })
  }
}

export const setAnonymousAllowed = (anonymousAllowed: boolean) => {
  useAccount.setState({ anonymousAllowed })
}

export const login = async (userid: string, password: string): Promise<void> => {
  const response = await fetch('/api/account/login', {
    method: 'POST',
    headers: accountHeaders(true),
    body: JSON.stringify({ userid, password }),
  })
  if (!response.ok) throw new Error(await readError(response))
  await loadAccount()
}

export const register = async (
  userid: string,
  password: string,
  bootstrapSecret?: string
): Promise<void> => {
  const response = await fetch('/api/account/register', {
    method: 'POST',
    headers: accountHeaders(true),
    body: JSON.stringify({ userid, password, bootstrapSecret }),
  })
  if (!response.ok) throw new Error(await readError(response))
  await loadAccount()
}

export const logout = async (): Promise<void> => {
  await fetch('/api/account/logout', {
    method: 'POST',
    headers: accountHeaders(true),
  }).catch(() => undefined)
  useAccount.setState({ user: null })
}
