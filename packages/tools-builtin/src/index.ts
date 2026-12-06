export const VERSION = '0.0.0';

export * from './checkpoint-tools.ts';
export * from './core.ts';
export * from './manifest.ts';
export * from './memory-tools.ts';
export * from './registry.ts';
export * from './retrieval-search-tool.ts';
// §10.6 v2：定时任务五件套（schedule_create / list / update / delete / history）
export * from './schedule-tools.ts';
// A-1 / ADR-0022：runtime bootstrap 用此模块把 RipgrepAdapter 包成 RipgrepSearchService。
//   tools-builtin 之外的包不直接依赖 @shanhai/retrieval 的 RgAdapter（避免 §3.2 边界扩散），
//   经本转出口即可。
export * from './services/ripgrep-search.ts';
// A-2 / ADR-0023：同上模式，把 SemanticChannelSource（@shanhai/retrieval）包成 SemanticSearchService。
export * from './services/semantic-search.ts';
// ADR-0019 / P0-5：runtime 装配需要 todo 状态桥接（completed ↔ done）与 working memory 守卫，
//   与 memory_* 同型经本转出口暴露给 kernel。
//   只导出 helper（不用 export *）：shell-tools 的同名 tool 由 registry.ts 提供 withRun 包装版。
export { getWorkingMemoryService, toCanonicalTodoStatus } from './shell-tools.ts';
// 皮肤系统：generate_skin / save_skin / list_skins / delete_skin
export * from './skin-tools.ts';
// ADR-0094：持久终端会话服务（kernel bootstrap 实例化并注入 ctx.services.terminals；
//   terminal_* 工具与 desktop 面板共用）。
export * from './terminal-service.ts';
