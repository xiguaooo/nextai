import clsx from 'clsx'
import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { IconCheckOutline16, IconChevronDownOutline14 } from '../base/icons.js'
import { ProviderLogo } from '../base/ProviderLogo.js'
import { setModel, useSite, type SiteModel } from '../../services/site.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ModelPicker.module.css'

/**
 * 输入区的模型选择器：按分组聚合展示，分组标题带供应商 AI logo，选中项打勾。
 * 触发器与「深度思考 / 联网搜索」同一行；菜单浮在触发器上方或下方，超出视口时内部滚动。
 */
export const ModelPicker = () => {
  const t = useTranslate()
  const models = useSite((state) => state.models)
  const modelId = useSite((state) => state.modelId)
  const [open, setOpen] = useState(false)

  const { anchorRef, floatingRef, position } = useAnchoredPosition<
    HTMLButtonElement,
    HTMLDivElement
  >(open, { side: 'top', align: 'start', maxHeight: 380, minSpace: 180 })
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false), { captureEscape: true })

  const current = models.find((model) => model.id === modelId) ?? models[0]

  const grouped = useMemo(() => {
    const map = new Map<string, { provider: string; models: SiteModel[] }>()
    for (const model of models) {
      const entry = map.get(model.groupName)
      if (entry) entry.models.push(model)
      else map.set(model.groupName, { provider: model.provider, models: [model] })
    }
    return [...map.entries()]
  }, [models])

  if (!models.length) {
    return null
  }

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={clsx(styles.trigger, open && styles.open)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={t('settingsModel')}
        onClick={() => setOpen((value) => !value)}
      >
        {current ? <ProviderLogo provider={current.provider} size={16} /> : null}
        <span className={styles.label}>{current?.displayName ?? t('settingsModel')}</span>
        <span className={styles.chev}>
          <IconChevronDownOutline14 />
        </span>
      </button>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.menu}
              style={position ?? undefined}
              role="listbox"
              aria-label={t('settingsModel')}
            >
              {grouped.map(([groupName, group]) => (
                <div key={groupName} className={styles.group}>
                  <div className={styles.groupLabel}>
                    <ProviderLogo provider={group.provider} size={16} />
                    <span>{groupName}</span>
                  </div>
                  {group.models.map((model) => {
                    const selected = model.id === current?.id
                    return (
                      <div
                        key={`${model.groupId}:${model.id}`}
                        role="option"
                        aria-selected={selected}
                        className={clsx(styles.option, selected && styles.selected)}
                        onClick={() => {
                          setModel(model.id)
                          setOpen(false)
                        }}
                      >
                        <span className={styles.optionText}>{model.displayName}</span>
                        {selected ? (
                          <span className={styles.check}>
                            <IconCheckOutline16 />
                          </span>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>,
            document.body
          )
        : null}
    </>
  )
}
