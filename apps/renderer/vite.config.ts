// SPEC §3.1：apps/renderer = React 18 + Vite UI。
// 本文件补全 renderer dev server 的最小骨架（vite + @vitejs/plugin-react + 端口 5173）。
// 不引入 dev/prod 双形态，M1-27 之后再按 SPEC 推进 HMR / preload-bundle。
//
// workspace 依赖（@shanhai/contracts: workspace:*）由 pnpm 软链到
//   apps/renderer/node_modules/@shanhai/contracts，import 直接 resolve 到
//   packages/contracts/dist/index.js，无需额外 alias。

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // [DEV] base: './' so the built index.html works under file:// (Electron desktop)
  //   when SHANHAI_RENDERER_MODE=file. Vite defaults to '/' which fails on file://
  //   because the browser resolves it to file:///assets/... (not found).
  base: './',
  server: {
    port: 5173,
    strictPort: true,
    host: '127.0.0.1',
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
  },
});
