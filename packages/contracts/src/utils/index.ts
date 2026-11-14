// sha256 是 Node-only（依赖 node:crypto），不能从顶层 barrel 暴露。
//   - Node 端（cli / kernel / guard / retrieval / storage / tools-builtin）
//     通过 `@shanhai/contracts/utils/sha256` subpath 直接引用。
//   - 顶层 `@shanhai/contracts` 只放可在浏览器/Electron-renderer 运行的纯类型 + uuid
//     cast 工厂；apps/renderer 的 vite 不会因此拉到 node:crypto 占位抛错。
export * from './json.ts';
export * from './resource.ts';
export * from './thinking.ts';
export * from './tool-args.ts';
export * from './uuid.ts';
