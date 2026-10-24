// W5 mission 层：mission report 渲染（纯字符串，便于快照测试）

import type { PhaseGateStatus, PhaseProgress } from './phase.ts';

export interface MissionTaskReportRow {
  id: string;
  phase: string;
  /** done/pending（来自 CHANGELOG） */
  status: string;
  attempts: number;
  lastOutcome: string | null;
  /** 最近一次失败的验收命令 */
  failedCommands: readonly string[];
  tokens: number;
  costUsd: number;
  wallMs: number;
}

export interface MissionBatchReportRow {
  batchId: string;
  status: string;
  phase: string | null;
  parallel: number;
  createdAt: string;
  total: number;
  passed: number;
  failures: Array<{ taskId: string; final: string; message: string | null }>;
}

export interface MissionGateReportRow {
  status: PhaseGateStatus;
  commands: string[];
  at?: string;
  failedCommands?: string[];
}

export interface MissionStateReportRow {
  taskId: string;
  status: string;
  humanGate: boolean;
  approvals: number;
  pendingKind: string | null;
}

export interface MissionReportInput {
  specFile: string;
  version: string;
  generatedAt: string;
  phases: PhaseProgress[];
  gates: Record<string, MissionGateReportRow>;
  tasks: MissionTaskReportRow[];
  batches: readonly MissionBatchReportRow[];
  usage: { tokens: number; costUsd: number; wallMs: number };
  openQuestions: Array<{ id: string; question: string; blockingTasks: string[] }>;
  states: MissionStateReportRow[];
}

export function renderMissionReport(input: MissionReportInput): string {
  const done = input.tasks.filter((t) => t.status === 'done').length;
  const lines: string[] = [
    `# Mission Report — ${input.specFile} v${input.version}`,
    '',
    `> 生成时间：${input.generatedAt}`,
    `> 任务进度：${done}/${input.tasks.length} · 用量：${fmtInt(input.usage.tokens)} tokens · $${input.usage.costUsd.toFixed(4)} · ${(input.usage.wallMs / 1000).toFixed(1)}s`,
    '',
    '## 阶段进度',
    '',
    '| 阶段 | 标题 | 完成/总数 | 阶段门禁 |',
    '|---|---|---|---|',
  ];
  for (const phase of input.phases) {
    const gate = input.gates[phase.phase];
    const gateText = gate === undefined ? '—' : gateLabel(gate);
    lines.push(
      `| ${phase.phase} | ${escapeCell(phase.title)} | ${phase.done}/${phase.total} | ${gateText} |`,
    );
  }
  const usedGates = Object.entries(input.gates).filter(([, g]) => g.commands.length > 0);
  if (usedGates.length > 0) {
    lines.push('', '### 门禁命令与结果', '');
    for (const [phase, gate] of usedGates) {
      lines.push(`- **${phase}** \`${gate.commands.join(' && ')}\` → ${gateLabel(gate)}`);
      if (gate.failedCommands !== undefined && gate.failedCommands.length > 0) {
        lines.push(`  - 失败命令：${gate.failedCommands.map((c) => `\`${c}\``).join(', ')}`);
      }
    }
  }

  lines.push(
    '',
    '## 任务',
    '',
    '| 任务 | 阶段 | 状态 | 尝试 | 最近结果 | tokens | 成本 |',
    '|---|---|---|---|---|---|---|',
  );
  for (const task of input.tasks) {
    const outcome =
      task.lastOutcome === null
        ? '—'
        : task.failedCommands.length > 0
          ? `${task.lastOutcome} (${task.failedCommands.join(', ')})`
          : task.lastOutcome;
    lines.push(
      `| ${task.id} | ${task.phase} | ${task.status} | ${task.attempts} | ${escapeCell(
        outcome,
      )} | ${fmtInt(task.tokens)} | $${task.costUsd.toFixed(4)} |`,
    );
  }

  if (input.batches.length > 0) {
    lines.push(
      '',
      '## 批次',
      '',
      '| 批次 | 状态 | 阶段 | 并行 | 通过/总数 |',
      '|---|---|---|---|---|',
    );
    for (const batch of input.batches) {
      lines.push(
        `| ${batch.batchId} | ${batch.status} | ${batch.phase ?? '*'} | ${batch.parallel} | ${batch.passed}/${batch.total} |`,
      );
    }
    const failures = input.batches.flatMap((batch) =>
      batch.failures.map((failure) => ({ ...failure, batchId: batch.batchId })),
    );
    if (failures.length > 0) {
      lines.push('', '失败明细：');
      for (const failure of failures) {
        lines.push(
          `- \`${failure.batchId}\` ${failure.taskId} → ${failure.final}${
            failure.message !== null ? ` — ${failure.message}` : ''
          }`,
        );
      }
    }
  }

  if (input.states.length > 0) {
    lines.push(
      '',
      '## 运行状态',
      '',
      '| 任务 | mission 状态 | humanGate | 批准数 | 待处理 |',
      '|---|---|---|---|---|',
    );
    for (const s of input.states) {
      lines.push(
        `| ${s.taskId} | ${s.status} | ${s.humanGate ? 'on' : 'off'} | ${s.approvals} | ${
          s.pendingKind ?? '—'
        } |`,
      );
    }
  }

  if (input.openQuestions.length > 0) {
    lines.push('', '## 待确认问题', '');
    for (const q of input.openQuestions) {
      const blocking = q.blockingTasks.length > 0 ? `（阻塞：${q.blockingTasks.join(', ')}）` : '';
      lines.push(`- **${q.id}** ${q.question}${blocking}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function gateLabel(gate: MissionGateReportRow): string {
  if (gate.status === 'skipped') return 'skipped（未配置 gate 命令）';
  return gate.status;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}
