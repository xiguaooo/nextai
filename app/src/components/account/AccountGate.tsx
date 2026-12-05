import type { ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useAccount } from '../../services/account.js'
import { useSite } from '../../services/site.js'
import { Button } from '../base/Button.js'
import { openAccountDialog } from './accountDialogState.js'
import styles from './Account.module.css'

/**
 * 聊天准入：站点关闭匿名聊天且未登录时，阻止进入输入框并引导登录。
 * 账号体系未启用（无 D1）或允许匿名时直接放行。
 */
export const AccountGate = ({ children }: { children: ReactNode }) => {
  const t = useTranslate()
  const ready = useAccount((state) => state.ready)
  const user = useAccount((state) => state.user)
  const anonymousAllowed = useAccount((state) => state.anonymousAllowed)
  const accountEnabled = useSite((state) => state.meta?.accountEnabled === true)

  if (!accountEnabled || anonymousAllowed || user) {
    return <>{children}</>
  }

  if (!ready) {
    return (
      <div className={styles.gate} role="status" aria-live="polite">
        {t('accountLoading')}
      </div>
    )
  }

  return (
    <div className={styles.gate}>
      <div className={styles.gateText}>{t('accountLoginRequired')}</div>
      <div className={styles.gateActions}>
        <Button onClick={() => openAccountDialog('login')}>{t('accountLogin')}</Button>
        <Button variant="outlined" onClick={() => openAccountDialog('register')}>
          {t('accountRegister')}
        </Button>
      </div>
    </div>
  )
}
