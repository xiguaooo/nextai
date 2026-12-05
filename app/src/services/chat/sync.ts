/**
 * 云端会话同步：以本机生成的稳定 clientId 为命名空间，增量上传/删除会话。
 * 只在本地会话变化后触发；失败静默（本地始终是事实来源）。
 */

import * as db from './db.js'
import type { Session, SessionSummary } from './types.js'
import { accessHeaders } from '../access.js'

const CLIENT_ID_KEY = 'chat-demo:client-id'

const randomId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((byte) => byte.toString(36).padStart(2, '0')).join('').slice(0, 32)
}

/** 本机稳定标识：首次生成后写入 localStorage。 */
export const clientId = (): string => {
  try {
    const saved = localStorage.getItem(CLIENT_ID_KEY)
    if (saved && /^[A-Za-z0-9_-]{6,64}$/.test(saved)) return saved
    const value = randomId()
    localStorage.setItem(CLIENT_ID_KEY, value)
    return value
  } catch {
    return randomId()
  }
}

/** 把本地会话转换为 Worker 接受的瘦身快照（只留可读内容）。 */
const toPayload = (session: Session) => ({
  id: session.id,
  title: session.title,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  messages: session.messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) =>
      message.role === 'user'
        ? { role: 'user', content: message.content }
        : {
            role: 'assistant',
            content: message.blocks.map((block) => (block.type === 'text' ? block.text : '')).join(''),
          }
    ),
})

const headers = () => ({
  'content-type': 'application/json',
  'x-client-id': clientId(),
  ...accessHeaders(),
})

/** 增量上传一组会话，并同步删除的会话 id。 */
export const pushSessions = async (upsert: Session[], deleted: string[]): Promise<void> => {
  if (!upsert.length && !deleted.length) return
  await fetch('/api/conversations', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ upsert: upsert.map(toPayload), deleted }),
  }).catch(() => {})
}

/** 拉取云端会话列表（只读汇总，是否覆盖本地由调用方决定）。 */
export const pullSummaries = async (): Promise<SessionSummary[]> => {
  try {
    const response = await fetch('/api/conversations', { headers: headers() })
    if (!response.ok) return []
    const body = (await response.json()) as {
      conversations?: Array<{ id: string; title: string; createdAt: number; updatedAt: number }>
    }
    return (body.conversations ?? []).map((conv) => ({
      id: conv.id,
      title: conv.title,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    }))
  } catch {
    return []
  }
}

/** 供全量上传（首次启用或手动同步）使用。 */
export const pushAll = async (summaries: SessionSummary[]): Promise<void> => {
  const sessions: Session[] = []
  for (const summary of summaries) {
    const session = await db.loadSession(summary.id)
    if (session) sessions.push(session)
  }
  // 分批，避免单次请求过大
  for (let i = 0; i < sessions.length; i += 10) {
    await pushSessions(sessions.slice(i, i + 10), [])
  }
}
