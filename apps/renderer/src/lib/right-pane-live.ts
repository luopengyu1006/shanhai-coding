/**
 * §C-rightpane-live — 右栏实时刷新节拍决策（纯函数，可单测）
 *
 *  背景：右栏两块数据的刷新入口原本只有「切会话」与「run.completed」，
 *    于是一轮 run 跑完之前，右栏数值完全冻结在上一轮。
 *    这里把「本拍要不要刷、刷哪几块」的决策抽出来，便于单测与复用。
 *
 *  事实：每轮 LLM 的 usage 已经在写 SQLite（orchestrator 的 recordUsageChunk），
 *    回退点行也在 beginTurn 时就已落库 —— 运行期只是没人去读。
 */

/** §C-rightpane-live：Dashboard 刷新间隔（ms） */
export const RIGHT_PANE_DASHBOARD_INTERVAL_MS = 2000;
/** §C-rightpane-live：回退点列表刷新间隔（ms）—— 状态变更频率低，不必更密 */
export const RIGHT_PANE_CHECKPOINT_INTERVAL_MS = 4000;

export interface RightPaneLiveInput {
  /** 当前激活会话；null = 无激活会话 */
  activeSessionId: string | null;
  /** 该会话是否有 run 正在跑 */
  hasRunningRun: boolean;
  /** 上次刷回退点的时刻（ms）；null = 从未刷过 */
  lastCheckpointAt: number | null;
  /** 当前时刻（ms） */
  now: number;
}

export interface RightPaneLiveDecision {
  /** 本拍是否要刷新 Dashboard */
  refreshDashboard: boolean;
  /** 本拍是否要刷新回退点列表 */
  refreshCheckpoints: boolean;
}

/**
 * §C-rightpane-live：决策本拍刷什么。
 *
 *  规则：
 *   · 没有激活会话 / 当前没有 run 在跑 → 什么都不刷（空闲时 0 IPC）
 *   · 有 run 在跑 → 刷 Dashboard（每 2s）
 *   · 有 run 在跑且距上次刷回退点 ≥ 4s → 同时刷回退点
 */
export function decideRightPaneLive(input: RightPaneLiveInput): RightPaneLiveDecision {
  if (!input.activeSessionId || !input.hasRunningRun) {
    return { refreshDashboard: false, refreshCheckpoints: false };
  }
  const refreshCheckpoints =
    input.lastCheckpointAt === null ||
    input.now - input.lastCheckpointAt >= RIGHT_PANE_CHECKPOINT_INTERVAL_MS;
  return { refreshDashboard: true, refreshCheckpoints };
}
