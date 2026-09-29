export const VERSION = '0.0.0';

export * from './checkpoint-tools.ts';
export * from './core.ts';
export * from './manifest.ts';
export * from './memory-tools.ts';
export * from './registry.ts';
// A-1 / ADR-0022：runtime bootstrap 用此模块把 RipgrepAdapter 包成 RetrievalServiceHandle。
//   tools-builtin 之外的包不直接依赖 @shanhai/retrieval 的 RgAdapter（避免 §3.2 边界扩散），
//   经本转出口即可。
export * from './services/ripgrep-search.ts';
