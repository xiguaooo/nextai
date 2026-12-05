import styles from './Logo.module.css'

/**
 * NextChat 品牌标识：圆角渐变徽标 + 居中的粗体 N 字母组合。
 * 纯 SVG，随主题着色，无需额外图片资源。
 */
export const LogoMark = ({ size = 28 }: { size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    className={styles.mark}
  >
    <defs>
      <linearGradient id="nextchat-grad" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
        <stop stopColor="#7EA6FF" />
        <stop offset="0.55" stopColor="#4D6BFE" />
        <stop offset="1" stopColor="#3B4FE0" />
      </linearGradient>
      <linearGradient id="nextchat-gloss" x1="0" y1="0" x2="0" y2="32" gradientUnits="userSpaceOnUse">
        <stop stopColor="#FFFFFF" stopOpacity="0.4" />
        <stop offset="0.5" stopColor="#FFFFFF" stopOpacity="0" />
      </linearGradient>
    </defs>
    <rect x="0" y="0" width="32" height="32" rx="9" fill="url(#nextchat-grad)" />
    <rect x="0" y="0" width="32" height="16" rx="9" fill="url(#nextchat-gloss)" />
    {/* 居中的粗体 N 字形 */}
    <path
      d="M10.2 21.6V10.4h2.9l5.7 7.2v-7.2h2.9v11.2h-2.82l-5.78-7.32v7.32H10.2Z"
      fill="#FFFFFF"
    />
  </svg>
)

/** 侧边栏 / 页头使用的组合标：徽标 + NextChat 字标 */
export const LogoWordmark = ({ size = 26 }: { size?: number }) => (
  <span className={styles.wordmark}>
    <LogoMark size={size} />
    <span className={styles.name} style={{ fontSize: size * 0.72 }}>
      Next<span className={styles.nameAccent}>Chat</span>
    </span>
  </span>
)
