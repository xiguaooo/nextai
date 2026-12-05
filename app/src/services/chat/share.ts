import { getVisibleMessages } from './branches.js'
import { getReplyText } from './reply.js'
import * as db from './db.js'
import type { AssistantMessage, Session } from './types.js'
import { accessHeaders } from '../access.js'

/** 分享用的消息：只保留可读正文与来源，不携带附件原件。 */
type ShareMessage = {
  role: 'user' | 'assistant'
  content: string
  sources?: Array<{ title: string; url: string; snippet?: string }>
}

const sourcesOf = (reply: AssistantMessage) => {
  const seen = new Set<string>()
  const sources: Array<{ title: string; url: string; snippet?: string }> = []
  for (const block of reply.blocks) {
    if (block.type !== 'web_search_tool_result') continue
    for (const item of block.content) {
      if (item.type !== 'web_search_result' || seen.has(item.url)) continue
      seen.add(item.url)
      sources.push({ title: item.title || item.url, url: item.url, snippet: item.snippet })
    }
  }
  return sources.length ? sources : undefined
}

/** 把会话展平成分享快照，供 Worker 存储为公开只读链接。 */
export const shareSession = async (sessionId: string): Promise<string> => {
  const session = await db.loadSession(sessionId)
  if (!session) throw new Error('会话不存在')

  const messages: ShareMessage[] = []
  for (const message of getVisibleMessages(session as Session)) {
    if (message.role === 'user') {
      if (message.content.trim()) messages.push({ role: 'user', content: message.content })
      continue
    }
    if (message.status === 'error' || message.stopReason === 'refusal') continue
    const text = getReplyText(message).trim()
    if (!text) continue
    messages.push({ role: 'assistant', content: text, sources: sourcesOf(message) })
  }
  if (!messages.length) throw new Error('这个对话还没有可分享的内容')

  const response = await fetch('/api/share', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...accessHeaders() },
    body: JSON.stringify({
      conversation: {
        id: session.id,
        title: session.title || '分享的对话',
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        messages,
      },
    }),
  })
  const body = (await response.json().catch(() => null)) as
    | { url?: string; error?: { message?: string } }
    | null
  if (!response.ok || !body?.url) {
    throw new Error(body?.error?.message || '分享失败，请稍后再试')
  }
  return body.url
}
