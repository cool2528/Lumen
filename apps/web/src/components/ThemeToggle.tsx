import type { Theme } from '../lib/theme';
import { IconMoon, IconSun } from './icons';

type Props = {
  theme: Theme;
  onToggle: () => void;
  className?: string;
};

/** 深/浅主题切换按钮：图标展示「切换后」的目标外观。 */
export default function ThemeToggle({ theme, onToggle, className = 'round-btn' }: Props) {
  const toLight = theme === 'dark';
  return (
    <button
      type="button"
      className={className}
      onClick={onToggle}
      aria-label={toLight ? '切换到浅色主题' : '切换到深色主题'}
      title={toLight ? '浅色主题' : '深色主题'}
    >
      {toLight ? <IconSun width={17} height={17} /> : <IconMoon width={17} height={17} />}
    </button>
  );
}
