// SPEC §9.8 / §19 M4-10 — Skill 自动激活（classifier 打分 + triggers 匹配）
//
//   §9.8 设计要点（精简版）：
//     1) 每次新 turn 调 `matchTrigger(query, threshold)` 取 top 命中
//     2) top-1 score >= threshold → 调 `activate(name)` 取 instructions 正文
//     3) 已激活的 skill 注入到 PromptBuildInput.activeSkill（§9.8 catalog 升级）
//     4) 阈值 + opt-in 开关 caller 可配（desktop / cli / test）
//
//   §3.2 DI：kernel 不依赖 @shanhai/plugins；本文件只消费一个 narrow duck-type
//     `SkillClassifierLike`。desktop 把 `SkillsLoaderRuntime` 实例传进来即可。
//
//   §0.4 显式失败：matchTrigger / activate 抛错或返 null → caller 视同「未命中」，
//     不阻塞 run（§10.4 规则 1 + §0.1 硬规则 10 实证）。

// ─── 1. Duck-type 契约 ─────────────────────────────────────

/**
 * §9.8 / §19 M4-10 — Skill 自动激活 duck-type（kernel 端 narrow 接口）。
 *   实际由 `SkillsLoaderRuntime`（@shanhai/plugins）实现。
 *
 * 设计意图：
 *   - `matchTrigger` 与 plugins 既有方法同型（jaccard 占位，M5-22 接 classifier）
 *   - `activate` 返 LoadedSkillView（kebab-case shape）而非 LoadedSkill（plugin 内私有）
 *     —— kernel 不 import plugin 内部 type
 *   - `isActivated` / `deactivate` 给 orchestrator / slash command 复用，不参与自动激活路径
 */
export interface SkillClassifierLike {
  /**
   * §9.8 classifier：query 命中若干已扫描 skill，返回按 score DESC 排序的命中列表。
   *   - score ∈ [0, 1]（jaccard）
   *   - 阈值 caller 传（缺省 0.3 与 SkillsLoaderRuntime 一致）
   *   - 未扫描或 query 为空 → 返空数组
   */
  matchTrigger(query: string, threshold?: number): Array<{ name: string; score: number }>;
  /**
   * 显式激活 / 自动激活都走这条；返 LoadedSkillView 或 null（未找到）。
   *   caller 拿到 instructions 拼到 system prompt。
   */
  activate(name: string): LoadedSkillView | null;
}

/**
 * Skill 激活视图（kernel 端窄化版）—— 与 LoadedSkill 子集对齐，
 *   但只暴露 kernel 需要的字段（不引入 @shanhai/plugins 依赖）。
 */
export interface LoadedSkillView {
  name: string;
  displayName: string;
  description: string;
  /** §9.8 instructions 正文（front-matter 之后 body） */
  instructions: string;
  /** 可选：触发词列表（用于诊断日志，不参与 prompt 注入） */
  triggers?: readonly string[];
  /** 可选：被禁止使用的场景（用于诊断日志） */
  whenNotToUse?: string;
}

// ─── 2. 配置 + 渲染 ─────────────────────────────────────

/** §9.8 classifier 阈值与开关 */
export interface ClassifierConfig {
  /** 触发阈值（jaccard score ≥ threshold 才激活）；缺省 0.3 */
  threshold?: number;
  /**
   * 同一 turn 内避免重复激活同名的 sticky 窗口（毫秒；缺省 0 = 每次 turn 重新评估）。
   * §0.1 hard rule 9：v1 不实现，caller 自行决定
   */
  stickyMs?: number;
}

/**
 * §9.8 activeSkill 渲染：把 LoadedSkillView 拼成 system.session 段内的 skill 块。
 *   输出格式稳定（带 `# 激活 Skill: <name>` + 触发词 + instructions 正文），
 *   LLM 可直接消费。
 */
export function renderActiveSkill(skill: LoadedSkillView): { name: string; renderedBody: string } {
  const lines: string[] = [];
  lines.push(`# 激活 Skill: ${skill.name} (${skill.displayName})`);
  if (skill.triggers && skill.triggers.length > 0) {
    lines.push(`触发词: ${skill.triggers.join(', ')}`);
  }
  if (skill.whenNotToUse) {
    lines.push(`禁用场景: ${skill.whenNotToUse}`);
  }
  lines.push('');
  lines.push(skill.instructions.trim());
  return { name: skill.name, renderedBody: lines.join('\n') };
}

/**
 * §9.8 classifier 主入口：取 top-1 命中 + activate + render。
 *   - classifier 缺 → null（无自动激活）
 *   - query 为空 / trim 后空 → null（不浪费 LLM token）
 *   - matchTrigger 抛错 → null（§0.4 不静默但 caller 视同未命中；上层兜底）
 *   - 激活失败 / 返 null → null
 *
 * §0.1 hard rule 9：本函数只做单 turn 评估；不实现 sticky / 多 skill / 反激活。
 *   那些由 caller（assembleContext）按 run 状态决定。
 */
export function classifyAndActivate(
  classifier: SkillClassifierLike | null | undefined,
  query: string,
  config?: ClassifierConfig,
): { name: string; renderedBody: string } | null {
  if (classifier === null || classifier === undefined) return null;
  const q = query.trim();
  if (q.length === 0) return null;
  const threshold = config?.threshold ?? 0.3;
  let hits: Array<{ name: string; score: number }>;
  try {
    hits = classifier.matchTrigger(q, threshold);
  } catch {
    // §0.4 显式失败但 §0.1 hard rule 10 实证：classifier 抛错不阻塞 run
    return null;
  }
  if (hits.length === 0) return null;
  const top = hits[0];
  if (!top) return null;
  let skill: LoadedSkillView | null;
  try {
    skill = classifier.activate(top.name);
  } catch {
    return null;
  }
  if (!skill) return null;
  return renderActiveSkill(skill);
}
