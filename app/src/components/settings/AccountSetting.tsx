import { useTranslate } from '../../i18n/index.js'
import { logout, useAccount } from '../../services/account.js'
import { useSite } from '../../services/site.js'
import { Button } from '../base/Button.js'
import { openAccountDialog } from '../account/accountDialogState.js'
import styles from './Settings.module.css'

/** 设置 > 账号：展示当前套餐额度，提供登录 / 退出。 */
export const AccountSetting = () => {
  const t = useTranslate()
  const ready = useAccount((state) => state.ready)
  const user = useAccount((state) => state.user)
  const accountEnabled = useSite((state) => state.meta?.accountEnabled === true)
  if (!accountEnabled) return null

  const plan = user?.plan
  const number = (value?: number) => (typeof value === 'number' ? value.toLocaleString() : '—')

  return (
    <div className={styles.cell}>
      <div className={styles.text}>
        <div className={styles.label}>{t('account')}</div>
        {!ready ? (
          <div className={styles.description}>{t('accountLoading')}</div>
        ) : user ? (
          <>
            <div className={styles.description}>{user.userid}</div>
            <div className={styles.description}>
              {t('accountPlan')} · {plan?.name ?? '—'}
            </div>
            <div className={styles.description}>
              {t('accountCreditsRemaining')} · {number(plan?.creditsRemaining)} {t('accountQuotaUnit')}
            </div>
          </>
        ) : (
          <div className={styles.description}>{t('accountNotLoggedIn')}</div>
        )}
      </div>
      {user ? (
        <Button variant="outlined" size="m" className={styles.cellButton} onClick={() => void logout()}>
          {t('accountLogout')}
        </Button>
      ) : (
        <Button size="m" className={styles.cellButton} onClick={() => openAccountDialog('login')}>
          {t('accountLogin')}
        </Button>
      )}
    </div>
  )
}
