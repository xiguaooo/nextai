import { create } from 'zustand'

/**
 * 侧边栏多选状态：进入多选后整行点击切换勾选，顶部显示已选数量，
 * 底部提供批量操作。与 cfai 的交互一致，并支持触摸端长按进入。
 */
type SiderSelectState = {
  selecting: boolean
  selected: Set<string>
}

export const useSiderSelect = create<SiderSelectState>(() => ({
  selecting: false,
  selected: new Set(),
}))

export const enterSelect = (seedId?: string) => {
  const selected = seedId ? new Set([seedId]) : new Set<string>()
  useSiderSelect.setState({ selecting: true, selected })
}

export const exitSelect = () => {
  useSiderSelect.setState({ selecting: false, selected: new Set() })
}

export const toggleSelected = (id: string) => {
  useSiderSelect.setState((state) => {
    if (!state.selecting) return state
    const selected = new Set(state.selected)
    if (selected.has(id)) selected.delete(id)
    else selected.add(id)
    return { ...state, selected }
  })
}

export const selectAll = (ids: string[]) => {
  useSiderSelect.setState((state) =>
    state.selecting ? { ...state, selected: new Set(ids) } : state
  )
}

export const clearSelection = () => {
  useSiderSelect.setState((state) =>
    state.selecting ? { ...state, selected: new Set() } : state
  )
}
