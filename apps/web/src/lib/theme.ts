/** 深 / 浅双主题：首次访问跟随系统，之后以 localStorage 为准。 */

export type Theme = 'dark' | 'light';

const THEME_KEY = 'lumen-theme';
const THEME_COLORS: Record<Theme, string> = { dark: '#070b14', light: '#edf1f6' };

export function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    /* 隐私模式下读不到存储时回退到系统偏好 */
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* 存储不可用时主题仅在本次会话生效 */
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLORS[theme];
  try {
    window.lumenDesktop?.setThemePreference?.(theme);
  } catch {
    /* Web/PWA 环境无此通道 */
  }
}
