import { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Theme } from '../lib/theme';
import { IconMinus, IconRestore, IconSquare, IconX } from './icons';
import ThemeToggle from './ThemeToggle';

type Props = {
  theme: Theme;
  onToggleTheme: () => void;
  /** 房间页时在标题栏中部展示房间号，入场页省略 */
  room?: string;
};

/**
 * 桌面端自绘标题栏（Electron frameless 窗口）。
 * macOS 红绿灯绘在左侧，其余平台窗口按钮绘在右侧，三平台行为一致；
 * 整条为拖拽区（-webkit-app-region: drag），按钮区 opt-out，双击背景切换最大化。
 */
export default function TitleBar({ theme, onToggleTheme, room }: Props) {
  const controls = window.lumenDesktop?.window;
  const isMac = window.lumenDesktop?.platform === 'darwin';
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!controls) return;
    let alive = true;
    void controls.isMaximized().then((v) => {
      if (alive) setMaximized(v);
    }).catch(() => undefined);
    const off = controls.onMaximizedChange(setMaximized);
    return () => {
      alive = false;
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!controls) return null;

  const toggleMaximize = () => controls.toggleMaximize();

  const windowButtons = (
    <>
      <button type="button" className="tb-btn" onClick={() => controls.minimize()} aria-label="最小化" title="最小化">
        <IconMinus width={15} height={15} />
      </button>
      <button type="button" className="tb-btn" onClick={toggleMaximize} aria-label={maximized ? '向下还原' : '最大化'} title={maximized ? '还原' : '最大化'}>
        {maximized ? <IconRestore width={14} height={14} /> : <IconSquare width={13} height={13} />}
      </button>
      <button type="button" className="tb-btn tb-close" onClick={() => controls.close()} aria-label="关闭" title="关闭（隐藏到托盘）">
        <IconX width={15} height={15} />
      </button>
    </>
  );

  // Tauri/WKWebView 不支持 CSS -webkit-app-region，由 JS 在背景按下时发起原生拖动；Electron 走 CSS
  const onDragMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (!('__TAURI_INTERNALS__' in window)) return;
    void getCurrentWindow().startDragging().catch(() => undefined);
  };

  return (
    <div className="titlebar" onDoubleClick={toggleMaximize} onMouseDown={onDragMouseDown}>
      {isMac && (
        <div className="tb-traffic" aria-label="窗口控制">
          <button type="button" className="tb-light tb-light-close" onClick={() => controls.close()} aria-label="关闭" title="关闭（隐藏到托盘）">
            <IconX width={10} height={10} />
          </button>
          <button type="button" className="tb-light tb-light-min" onClick={() => controls.minimize()} aria-label="最小化" title="最小化">
            <IconMinus width={10} height={10} />
          </button>
          <button type="button" className="tb-light tb-light-max" onClick={toggleMaximize} aria-label={maximized ? '向下还原' : '最大化'} title={maximized ? '还原' : '最大化'}>
            {maximized ? <IconRestore width={9} height={9} /> : <IconSquare width={9} height={9} />}
          </button>
        </div>
      )}

      <div className="tb-brand">
        <img src="/icon.svg" alt="" width={18} height={18} />
        <span className="tb-name">SendShuttle</span>
        <span className="tb-name-cn">传梭</span>
      </div>

      {room && (
        <div className="tb-room" aria-label={`当前房间 ${room}`}>
          <span className="room-dot" />
          <span>{room}</span>
        </div>
      )}

      <div className="tb-spacer" />

      <div className="tb-actions">
        <ThemeToggle theme={theme} onToggle={onToggleTheme} className="tb-btn tb-theme" />
        {!isMac && windowButtons}
      </div>
    </div>
  );
}
