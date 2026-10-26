// SPEC §0.1 / §17.1 — shanhai CLI 版本号
// 与根 package.json / @shanhai/contracts / @shanhai/kernel 保持一致。
// 未来切换到集中发布脚本时，可改为动态读取 package.json。
//
// P0 契约加固：mission 的兼容性由 missionProtocol / missionResultSchema 判定，
// 不再依赖 VERSION（构建版本当前固定 0.0.0，随后续发布脚本注入）。
export const MISSION_PROTOCOL_VERSION = 1;
export const MISSION_RESULT_SCHEMA_VERSION = '1';
export const VERSION = '0.0.0';
