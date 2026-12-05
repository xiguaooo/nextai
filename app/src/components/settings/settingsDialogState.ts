import { create } from 'zustand'
import { useSite } from '../../services/site.js'

/** 设置弹窗的分组：通用设置 / 数据管理 */
export type SettingsSection = 'general' | 'data'

/** 设置弹窗：侧边栏底部、没有可用模型时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 站点未配置供应商时打开设置并选中「数据管理」，返回是否已有可选模型 */
export const ensureApiKey = () => {
  if (useSite.getState().models.length > 0) {
    return true
  }
  openSettings('data')
  return false
}
