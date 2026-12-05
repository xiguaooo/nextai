import { create } from 'zustand'

/** 账号弹窗：登录 / 注册二选一；聊天页与设置页都可打开 */
export type AccountDialogMode = 'login' | 'register'

export const useAccountDialog = create(() => ({
  open: false,
  mode: 'login' as AccountDialogMode,
}))

export const openAccountDialog = (mode: AccountDialogMode = 'login') =>
  useAccountDialog.setState({ open: true, mode })

export const closeAccountDialog = () => useAccountDialog.setState({ open: false })
