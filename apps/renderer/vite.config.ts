// SPEC §3.1：apps/renderer = React 18 + Vite UI。
// 本文件补全 renderer dev server 的最小骨架（vite + @vitejs/plugin-react）。
// 不引入 dev/prod 双形态，M1-27 之后再按 SPEC 推进 HMR / preload-bundle。
//
// workspace 依赖（@shanhai/contracts: workspace:*）由 pnpm 软链到
//   apps/renderer/node_modules/@shanhai/contracts，import 直接 resolve 到
//   packages/contracts/dist/index.js，无需额外 alias。
//
// 端口：
//   · 默认 5173（与 §2.2 一致）
//   · 可由 SHANHAI_RENDERER_PORT 环境变量覆盖（端口冲突时使用，dev.mjs 同步使用）

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const DEFAULT_PORT = 5173;
const port = Number.parseInt(process.env['SHANHAI_RENDERER_PORT'] ?? '', 10);
const rendererPort = Number.isFinite(port) && port > 0 ? port : DEFAULT_PORT;

export default defineConfig({
  plugins: [react()],
  // [DEV] base: './' so the built index.html works under file:// (Electron desktop)
  //   when SHANHAI_RENDERER_MODE=file. Vite defaults to '/' which fails on file://
  //   because the browser resolves it to file:///assets/... (not found).
  base: './',
  server: {
    port: rendererPort,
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
