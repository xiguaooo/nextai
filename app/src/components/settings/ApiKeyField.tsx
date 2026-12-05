import { useState } from 'react'
import { useSite, loadSite } from '../../services/site.js'
import { getAccessPassword, setAccessPassword } from '../../services/access.js'
import { useTranslate } from '../../i18n/index.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import styles from './Settings.module.css'

/** 模型选择：站点托管模型列表，选中项持久化到本机。 */
export const ModelField = () => {
  const t = useTranslate()
  const models = useSite((state) => state.models)
  const modelId = useSite((state) => state.modelId)
  const meta = useSite((state) => state.meta)

  if (models.length === 0) {
    return (
      <div className={styles.cell}>
        <div className={styles.text}>
          <div className={styles.label}>{t('settingsModel')}</div>
          <div className={styles.error}>
            {meta ? t('settingsNoModels') : t('settingsModelLoading')}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.cell}>
      <div className={styles.text}>
        <div className={styles.label}>{t('settingsModel')}</div>
        <div className={styles.description}>{t('settingsModelDescription')}</div>
      </div>
      <div className={styles.apiKeyInput}>
        <Select
          ariaLabel={t('settingsModel')}
          value={modelId ?? models[0].id}
          options={models.map((model) => ({
            value: model.id,
            label: `${model.displayName} · ${model.groupName}`,
          }))}
          onChange={(value) => useSite.setState({ modelId: value })}
        />
      </div>
    </div>
  )
}

/** 可选的站点访问密码：仅在管理员开启 ACCESS_PASSWORD 时需要填写。 */
export const AccessField = () => {
  const t = useTranslate()
  const [value, setValue] = useState(() => getAccessPassword())
  const required = useSite((state) => state.meta?.accessRequired === true)

  return (
    <div className={styles.cell}>
      <div className={styles.text}>
        <div className={styles.label}>{t('settingsAccessPassword')}</div>
        <div className={styles.description}>
          {required ? t('settingsAccessPasswordRequired') : t('settingsAccessPasswordOptional')}
        </div>
      </div>
      <div className={styles.apiKeyInput}>
        <input
          type="password"
          placeholder={t('settingsAccessPasswordPlaceholder')}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <span className={styles.divider} />
        <button
          type="button"
          className={styles.confirm}
          disabled={!value.trim()}
          onClick={() => {
            setAccessPassword(value.trim())
            showToast({ key: 'settingsAccessSaved' })
            void loadSite()
          }}
        >
          {t('confirm')}
        </button>
      </div>
    </div>
  )
}
