/**
 * 可选的站点访问密码：仅当 Worker 配置了 ACCESS_PASSWORD 时需要。
 * 与 DeepSeek Key 无关；密钥只在 Worker/管理台，前端永不持有。
 */

const KEY = 'chat-demo:access-password'

export const getAccessPassword = (): string => {
  try {
    return localStorage.getItem(KEY) ?? ''
  } catch {
    return ''
  }
}

export const setAccessPassword = (value: string): void => {
  try {
    if (value) {
      localStorage.setItem(KEY, value)
    } else {
      localStorage.removeItem(KEY)
    }
  } catch {
    // 存储不可用时只在内存（通过 header）生效
  }
}

/** 统一附加到同源接口请求上的鉴权头 */
export const accessHeaders = (): Record<string, string> => {
  const password = getAccessPassword()
  return password ? { 'x-access-password': password } : {}
}
