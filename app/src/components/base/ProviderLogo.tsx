/**
 * 供应商 AI logo 徽标：用品牌色 + 简化字形区分 DeepSeek / Gemini / OpenAI 等。
 * 不依赖外部图片，纯内联 SVG，随主题自适应，尺寸由 size 控制。
 */
const marques: Record<
  string,
  { bg: string; fg: string; glyph: 'deepseek' | 'google' | 'openai' | 'command' | 'generic' }
> = {
  deepseek: { bg: 'linear-gradient(135deg, #4d6bfe, #6b8bff)', fg: '#fff', glyph: 'deepseek' },
  google: { bg: 'linear-gradient(135deg, #4285f4, #34a853 55%, #fbbc05)', fg: '#fff', glyph: 'google' },
  openai: { bg: 'linear-gradient(135deg, #10a37f, #0d8a6a)', fg: '#fff', glyph: 'openai' },
  commandcode: { bg: 'linear-gradient(135deg, #6b5cff, #9a6bff)', fg: '#fff', glyph: 'command' },
}

const Glyph = ({ glyph, size }: { glyph: string; size: number }) => {
  const s = size
  switch (glyph) {
    case 'deepseek':
      // 一只简化的鲸鱼/浪花，呼应 DeepSeek
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M4 14c2-3 5-4 8-3 2 .6 3 2 3 4 0 2-2 3-4 2 1-1 1-2 0-2.5-2-.8-4 .3-5 2.5L4 14Z"
            fill="currentColor"
          />
          <circle cx="16.5" cy="9" r="1.6" fill="currentColor" />
        </svg>
      )
    case 'google':
      // 四角星（Gemini 灵感的火花）
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M12 3c.8 4.4 2.8 6.4 7 7-4.2.6-6.2 2.6-7 7-.8-4.4-2.8-6.4-7-7 4.2-.6 6.2-2.6 7-7Z"
            fill="currentColor"
          />
        </svg>
      )
    case 'openai':
      // 六边形环
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M12 4.2 18.2 8v7.4L12 19.8 5.8 15.4V8L12 4.2Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'command':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M8 8 4 12l4 4M16 8l4 4-4 4"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    default:
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden>
          <circle cx="12" cy="12" r="7" stroke="currentColor" strokeWidth="1.8" />
        </svg>
      )
  }
}

export const ProviderLogo = ({
  provider,
  size = 18,
}: {
  provider: string
  size?: number
}) => {
  const marque = marques[provider] ?? {
    bg: 'linear-gradient(135deg, #9aa6c0, #b7c1d8)',
    fg: '#fff',
    glyph: 'generic',
  }
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.3),
        background: marque.bg,
        color: marque.fg,
        flexShrink: 0,
      }}
    >
      <Glyph glyph={marque.glyph} size={Math.round(size * 0.66)} />
    </span>
  )
}
