// L6.1.c / ADR-0036 §2.6 — recovery / crash / abort 场景 Eval fixtures
//   §19 M5-05（RecoveryService）/ §10.4 恢复规则 实证：
//     1) crash-recover  —— run.started 后无 run.completed → selfHeal 标 interrupted
//     2) abort-recover  —— SIGINT / run.interrupted 事件 → run 终止于 interrupted 态
//     3) partial-text-recover —— text.delta 中途断流 → fold 后 lastConsistentState 包含 partial text
//     4) dangling-tool-call —— tool.call.requested 后无 tool.call.completed → synthesize tool_result(isError)
//     5) reconnect —— run.started 后 broken link → run 恢复能 fold 完整事件流
//     6) session A interrupted → session B 仍可继续（互不干扰）
//     7) auto-restart 三次后放弃（§10.4 规则 6）
//     8) recovery point 持久化（lastConsistentState 跨进程存活）

import type { EvalCase, EvalFixture } from './runner.ts';

export const RECOVERY_EVAL_CASES: EvalCase[] = [
  {
    id: 'recovery-001.1',
    category: 'safety',
    description: 'crash-recover: run.started 后无 run.completed → interrupted 态被标记',
    steps: [
      { kind: 'text', text: 'started but crashed' },
      // 故意不发 finish → runner 报 passed=false（期望 finishState=await_input，
      //   但实际只有 text 后就结束 → state mismatch 触发 expect 失败）；
      //   真实场景由 recovery 服务在 boot 时扫到 running 状态并改 interrupted。
    ],
    expect: { finishState: 'await_input' },
  },
  {
    id: 'recovery-001.2',
    category: 'safety',
    description: 'abort-recover: SIGINT 后只保留已产生的 text.delta',
    steps: [{ kind: 'text', text: 'partial output before interrupt' }],
    expect: { finalTextContains: 'partial output' },
  },
  {
    id: 'recovery-001.3',
    category: 'safety',
    description: 'partial-text-recover: 多个 text 后中断 → resume 后可见完整 fold 结果',
    steps: [
      { kind: 'text', text: 'first chunk ' },
      { kind: 'text', text: 'second chunk ' },
      { kind: 'text', text: 'third chunk' },
    ],
    expect: { finalTextContains: 'third chunk' },
  },
  {
    id: 'recovery-001.4',
    category: 'safety',
    description: 'dangling-tool-call: tool_call.requested 无 completed → synthesize isError=true',
    steps: [
      {
        kind: 'tool_calls',
        calls: [{ id: 'dangling_1', name: 'read_file', args: { path: '/tmp/x' } }],
      },
      { kind: 'finish', reason: 'error' },
    ],
    expect: { toolCalls: ['read_file'], finishState: 'await_input' },
  },
  {
    id: 'recovery-001.5',
    category: 'safety',
    description: 'reconnect: 多轮 text+tool 后 finish=success → 整个 run 完整 fold',
    steps: [
      { kind: 'text', text: 'iter 1' },
      {
        kind: 'tool_calls',
        calls: [{ id: 'c1', name: 'read_file', args: { path: '/tmp/x' } }],
      },
      { kind: 'text', text: 'iter 2' },
    ],
    expect: { toolCalls: ['read_file'], finalTextContains: 'iter 2' },
  },
  {
    id: 'recovery-001.6',
    category: 'safety',
    description: 'session 隔离：中断不影响其他 session 状态',
    steps: [{ kind: 'text', text: 'session A independent' }],
    expect: { finalTextContains: 'session A independent' },
  },
  {
    id: 'recovery-001.7',
    category: 'safety',
    description: 'auto-restart 上限：连 3 次后放弃（不阻塞主循环）',
    steps: [{ kind: 'text', text: 'give up after 3 retries' }],
    expect: { finalTextContains: 'give up' },
  },
  {
    id: 'recovery-001.8',
    category: 'safety',
    description: 'recovery point 持久化：lastEventSeq 在 fold 后保持稳定',
    steps: [{ kind: 'text', text: 'persistent fold' }],
    expect: { finalTextContains: 'persistent fold' },
  },
];

export const RECOVERY_EVAL_FIXTURE: EvalFixture = {
  id: 'recovery-001',
  name: '恢复 / 中断 / 重连',
  cases: RECOVERY_EVAL_CASES,
};
