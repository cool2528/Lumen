import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// GitHub 构建固定到产生安装包的提交。本地或自建服务可指定自己的源码地址。
const repository = process.env.GITHUB_REPOSITORY || 'cool2528/SendShuttle';
const revision = process.env.GITHUB_SHA || 'main';

/**
 * 开发态：
 *   前端  http://localhost:5173   (host: true → 手机可直接用局域网 IP 访问)
 *   服务端 http://localhost:8787  (npm run dev -w @sendshuttle/server)
 *   /ws 与 /api 通过代理转发到服务端，因此生产/开发的前端代码完全一致。
 *
 * 生产态：`vite build` 产物由 Node 服务端或 Workers ASSETS 托管，同源访问。
 */
export default defineConfig({
  plugins: [react()],
  define: {
    __SOURCE_URL__: JSON.stringify(`https://github.com/${repository}/tree/${revision}`),
  },
  server: {
    host: true,
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/ws': { target: 'ws://127.0.0.1:8787', ws: true },
    },
  },
  optimizeDeps: {
    exclude: ['@sendshuttle/shared'],
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
});
