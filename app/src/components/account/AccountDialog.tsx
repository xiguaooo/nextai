import { useState, type FormEvent } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  login as loginAccount,
  register as registerAccount,
  useAccount,
} from '../../services/account.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { closeAccountDialog, useAccountDialog, type AccountDialogMode } from './accountDialogState.js'
import styles from './Account.module.css'

/** 登录 / 注册弹窗：切换模式时共用同一个表单，提交后刷新账号态。 */
export const AccountDialog = () => {
  const open = useAccountDialog((state) => state.open)
  return open ? <AccountForm initialMode={useAccountDialog.getState().mode} /> : null
}

const AccountForm = ({ initialMode }: { initialMode: AccountDialogMode }) => {
  const t = useTranslate()
  const [mode, setMode] = useState<AccountDialogMode>(initialMode)
  const [userid, setUserid] = useState('')
  const [password, setPassword] = useState('')
  const [bootstrapSecret, setBootstrapSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const account = useAccount((state) => state.user)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (mode === 'login') {
        await loginAccount(userid.trim(), password)
      } else {
        await registerAccount(userid.trim(), password, bootstrapSecret.trim() || undefined)
      }
      closeAccountDialog()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t(mode === 'login' ? 'accountLoginTitle' : 'accountRegisterTitle')}
      closable
      className={styles.dialog}
      onClose={() => {
        if (!busy) closeAccountDialog()
      }}
    >
      <form className={styles.form} onSubmit={submit}>
        {account ? (
          <div className={styles.signedIn}>
            <div className={styles.email}>{account.userid}</div>
            <div className={styles.plan}>{account.plan?.name ?? t('accountNotLoggedIn')}</div>
          </div>
        ) : null}
        <label className={styles.field}>
          <span>{t('accountUserid')}</span>
          <input
            type="text"
            autoComplete="username"
            required
            minLength={3}
            maxLength={64}
            spellCheck={false}
            value={userid}
            placeholder={t('accountUseridPlaceholder')}
            onChange={(event) => setUserid(event.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span>{t('accountPassword')}</span>
          <input
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
            minLength={mode === 'register' ? 8 : undefined}
            value={password}
            placeholder={t('accountPasswordPlaceholder')}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {mode === 'register' ? (
          <label className={styles.field}>
            <span>{t('accountBootstrapSecret')}</span>
            <input
              type="password"
              autoComplete="off"
              value={bootstrapSecret}
              placeholder={t('accountBootstrapHint')}
              onChange={(event) => setBootstrapSecret(event.target.value)}
            />
          </label>
        ) : null}
        {error ? <div className={styles.error} role="alert">{error}</div> : null}
        <Button type="submit" block disabled={busy}>
          {t(
            busy
              ? mode === 'login'
                ? 'accountLoggingIn'
                : 'accountRegistering'
              : mode === 'login'
                ? 'accountLogin'
                : 'accountRegister'
          )}
        </Button>
        <button
          type="button"
          className={styles.toggle}
          disabled={busy}
          onClick={() => {
            setError(null)
            setMode(mode === 'login' ? 'register' : 'login')
          }}
        >
          {t(mode === 'login' ? 'accountToggleRegister' : 'accountToggleLogin')}
        </button>
      </form>
    </Modal>
  )
}
