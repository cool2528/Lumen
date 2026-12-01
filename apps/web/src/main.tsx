import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';

// PWA：仅在生产构建注册，避免开发热更新被缓存干扰
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* 注册失败不影响主流程 */
    });
  });
}

// 移动端：阻止双击缩放带来的输入抖动（iOS Safari）
document.addEventListener(
  'dblclick',
  (e) => {
    if ((e.target as HTMLElement)?.tagName !== 'INPUT') e.preventDefault();
  },
  { passive: false },
);

const root = document.getElementById('root');
if (root) {
  ReactDOM.createRoot(root).render(<App />);
}
