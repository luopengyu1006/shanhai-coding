// ADR-0091 §14.4（修复编排 v1）：vision 修复诊断的 bootstrap 装配实现。
//   - 端口契约见 orchestrator.VisionRepairPort；本文件只负责「怎么调 vision 模型」；
//   - 每任务键 ≤2 次诊断（成本闸门，含失败尝试——防止非 vision 端点反复烧钱）；
//   - 任何失败（无 vision 模型 / 端点报错 / 超限）都返回 null —— orchestrator
//     保持仅标记文本的降级路径，不静默假实现（ADR-0018）。
import type { LlmStreamChunk } from '@shanhai/contracts';
import type { VisionRepairPort } from '../orchestrator/orchestrator.ts';

const VISION_REPAIR_MAX_PER_TASK = 2;
const COUNTER_MAP_MAX = 256;

const VISION_REPAIR_SYSTEM = `你是浏览器自动化任务的视觉诊断器。给你一张任务失败时抓取的页面截图与失败上下文，输出：
1. 失败根因（页面上实际发生了什么：弹窗/登录墙/元素被遮挡/验证码/canvas 渲染等）；
2. 对程序下一步修复的具体建议（改哪个步骤、换成什么目标、或该人工介入）。
要求：中文，≤200 字，直接给结论，不要复述截图内容。`;

export interface VisionRepairDeps {
  enabled: boolean;
  chat?:
    | ((req: {
        role: string;
        messages: unknown[];
        tools?: unknown[];
        meta: { sessionId: string; runId: string; purpose: string; attempt: number };
      }) => AsyncIterable<unknown>)
    | undefined;
  /** 每任务键诊断上限；默认 2（ADR-0091 决策 8）。 */
  maxPerTask?: number;
}

/** 从工具 args 提取稳定的任务键（browser_task 的 taskKey/task；缺省 'default' 合桶）。 */
function visionTaskKeyOf(args: unknown): string {
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const a = args as Record<string, unknown>;
    for (const key of ['taskKey', 'task', 'url', 'name']) {
      const v = a[key];
      if (typeof v === 'string' && v.length > 0) return v.slice(0, 120);
    }
  }
  return 'default';
}

export function createVisionRepair(deps: VisionRepairDeps): VisionRepairPort | undefined {
  if (!deps.enabled) return undefined;
  const chat = deps.chat;
  if (chat === undefined) return undefined;
  const maxPerTask = deps.maxPerTask ?? VISION_REPAIR_MAX_PER_TASK;
  const counters = new Map<string, number>();

  return {
    async diagnose(input) {
      const key = visionTaskKeyOf(input.args);
      const used = counters.get(key) ?? 0;
      if (used >= maxPerTask) return null; // 超限：显式降级（不再产生 vision 成本）
      counters.set(key, used + 1);
      if (counters.size > COUNTER_MAP_MAX) {
        // 容量闸：防长会话计数表泄漏（淘汰最早键即可，语义是尽力而为的限流）
        const first = counters.keys().next();
        if (!first.done) counters.delete(first.value);
      }

      const userText =
        `工具 ${input.toolName} 失败` +
        (input.errorCode !== undefined && input.errorCode.length > 0
          ? `（${input.errorCode}）`
          : '') +
        `：${input.errorText}\n请根据截图诊断失败原因并给出下一步修复建议。`;
      const messages: unknown[] = [
        { role: 'system', content: VISION_REPAIR_SYSTEM },
        {
          role: 'user',
          parts: [
            { type: 'text', text: userText },
            ...input.images.map((img) => ({
              type: 'image',
              mimeType: img.mimeType,
              data: img.data,
            })),
          ],
        },
      ];

      try {
        let text = '';
        const stream = chat({
          role: 'vision',
          messages,
          meta: {
            sessionId: input.sessionId ?? '',
            runId: input.runId ?? '',
            purpose: 'vision_repair',
            attempt: used + 1,
          },
        });
        for await (const chunk of stream as AsyncIterable<LlmStreamChunk>) {
          if (chunk.type === 'text_delta') text += chunk.text;
        }
        const trimmed = text.trim();
        return trimmed.length > 0 ? trimmed : null;
      } catch {
        // vision 调用失败：显式降级为仅标记文本（orchestrator 的 catch 也会兜底）
        return null;
      }
    },
  };
}
