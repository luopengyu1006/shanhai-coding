// ADR-0085 / P2-2：典型工作流模板（按 stage 注入到 system.workflow 段）。
//
// 目标：让 LLM 在每个 stage 看到「下一步该做什么」的最佳实践脚手架，
//   减少"乱调工具"和"长任务跑飞"。
//
// 设计原则：
//   1. 每模板 ≤300 字符（控制 token 开销）
//   2. 不进 cache prefix（放 system.session_dynamic 之后）—— stage 切换会变
//   3. §0.1 hard rule 10：模板出错降级为返空字符串

import type { AgentStage } from '@shanhai/contracts';

/** 工作流模板渲染结果 */
export interface WorkflowTemplate {
  /** 模板名（用于 trace 标签） */
  name: string;
  /** 渲染后的文本 */
  text: string;
}

/** 模板总字符数上限（避免拉爆 prompt） */
const MAX_TEMPLATE_CHARS = 300;

const TEMPLATES: Readonly<Record<AgentStage, string>> = {
  explore: `# 工作流：探索代码（explore）
- 优先 grep / codeintel_symbols 定位可疑位置（不要盲 read_file）
- 找到关键文件后 read_file 拿内容
- 不确定时 ask_user 澄清，不要硬猜
- 已定位充分 → 直接动手实现；连续多轮无新发现 → ask_user 汇报进展，不要无限 grep`,
  plan: `# 工作流：规划（plan）
- 用 todo_write 列出子任务；之后用 todo_patch 按 id 增量改状态
- 改代码前必 read_file（write_file 不允许未读先写）
- 与用户对齐方向 → 用 ask_user 确认重大决策`,
  implement: `# 工作流：实现（implement）
- 修改前必 read_file → edit_file / write_file → 立即 read 验证
- 大改动分多步：先小 patch → 测试 → 再大改
- 工具调用失败时换 suggestedTool，不要盲试同 args`,
  verify: `# 工作流：验证（verify）
- 跑测试 / lint / typecheck：run_command
- 失败看 stderr 前 200 行，不要全 dump 进 context
- 修一处后重跑测试 → 反复直到绿
- 用 finish_run 结束（附 summary）`,
  review: `# 工作流：评审（review）
- 重新读关键改动文件确认无遗漏
- 与原需求对比（避免做多余的事）
- ask_user 确认"是否需要进一步修改"`,
  cleanup: `# 工作流：收尾（cleanup）
- git_status 检查未提交改动
- 删除临时文件 / artifact
- git_commit 提交（commit message 含 summary）
- finish_run 关闭 session`,
};

/**
 * 按 stage 渲染工作流模板。
 *   - 未知 stage 返空字符串（不抛错）
 *   - 超 MAX_TEMPLATE_CHARS 自动截断
 */
export function renderWorkflowTemplate(stage: AgentStage): WorkflowTemplate {
  const raw = TEMPLATES[stage] ?? '';
  const text = raw.length > MAX_TEMPLATE_CHARS ? `${raw.slice(0, MAX_TEMPLATE_CHARS - 3)}...` : raw;
  return { name: `workflow.${stage}`, text };
}
