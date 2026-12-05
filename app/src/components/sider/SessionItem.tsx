import clsx from 'clsx'
import { memo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconCheckOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconLinkOutline16,
  IconTrashOutline16,
} from '../base/icons.js'
import { renameSession, selectSession } from '../../services/chat/store.js'
import { shareSession } from '../../services/chat/share.js'
import { showToast } from '../base/toastState.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { closeMobileSider } from './mobileSiderState.js'
import { enterSelect } from './siderSelectState.js'
import styles from './SessionItem.module.css'

/** 分享会话：生成公开只读链接并复制到剪贴板。 */
const share = async (sessionId: string) => {
  try {
    const url = await shareSession(sessionId)
    const absolute = new URL(url, location.origin).toString()
    await navigator.clipboard.writeText(absolute).catch(() => {})
    showToast({ key: 'shareCopied' })
  } catch (error) {
    showToast({
      key: 'shareFailed',
      params: { message: error instanceof Error ? error.message : String(error) },
      type: 'error',
    })
  }
}

/** 长按进入多选；移动端没有 hover 的「更多」按钮之外的另一条入口 */
const LONG_PRESS_MS = 480

export const SessionItem = memo(function SessionItem({
  session,
  active,
  selected,
  selecting,
  onToggle,
  onDelete,
}: {
  session: SessionSummary
  active: boolean
  selected: boolean
  selecting: boolean
  onToggle: () => void
  onDelete: () => void
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const pressTimer = useRef<number>(0)
  const longPressed = useRef(false)
  const displayTitle = session.title || t('untitledChat')

  const clearPress = () => {
    window.clearTimeout(pressTimer.current)
    pressTimer.current = 0
  }

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        className={styles.renameInput}
        defaultValue={displayTitle}
        autoFocus
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
            setEditing(false)
          }
        }}
      />
    )
  }

  return (
    <div
      className={clsx(
        styles.item,
        active && styles.active,
        selecting && styles.selecting,
        selected && styles.checked
      )}
      onClick={() => {
        // 长按已经进入多选并选中了本项：吞掉随后触发的 click，避免立刻取消选中
        if (longPressed.current) {
          longPressed.current = false
          return
        }
        if (selecting) {
          onToggle()
          return
        }
        selectSession(session.id)
        closeMobileSider()
      }}
      onPointerDown={() => {
        if (selecting) return
        longPressed.current = false
        clearPress()
        pressTimer.current = window.setTimeout(() => {
          longPressed.current = true
          enterSelect(session.id)
        }, LONG_PRESS_MS)
      }}
      onPointerUp={clearPress}
      onPointerLeave={clearPress}
      onPointerCancel={clearPress}
      onContextMenu={(event) => {
        // 触摸端长按会弹系统菜单；多选已由长按触发，这里阻止默认菜单
        if (longPressed.current || selecting) {
          event.preventDefault()
        }
      }}
    >
      {selecting ? (
        <span className={clsx(styles.check, selected && styles.checkOn)}>
          {selected ? <IconCheckOutline16 /> : null}
        </span>
      ) : null}
      <div className={styles.title}>{displayTitle}</div>
      {selecting ? null : (
        <div className={styles.action} onClick={(event) => event.stopPropagation()}>
          <Menu
            options={[
              {
                key: 'rename',
                label: t('sessionItemMenuRenameOption'),
                icon: <IconEditOutline16 />,
                onSelect: () => setEditing(true),
              },
              {
                key: 'share',
                label: t('share'),
                icon: <IconLinkOutline16 />,
                onSelect: () => void share(session.id),
              },
              {
                key: 'multi',
                label: t('selectChats'),
                icon: <IconCheckOutline16 />,
                onSelect: () => enterSelect(session.id),
              },
              {
                key: 'delete',
                label: t('delete'),
                icon: <IconTrashOutline16 />,
                danger: true,
                onSelect: onDelete,
              },
            ]}
          >
            {({ toggle }) => (
              <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
            )}
          </Menu>
        </div>
      )}
    </div>
  )
})
