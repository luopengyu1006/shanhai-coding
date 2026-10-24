// W1 mission 层：规格编译器
//   输入：AgentHub 类规格文档（唯一真相源）+ 裁决记录 + 变更流水
//   输出：MissionBacklog（机器可读任务书）+ MissionSpecLock（契约基线）
//
// 设计取舍：
//   * 只解析「整行表格」形态的任务表，不做通用 markdown 解析；
//   * 验收命令从反引号片段提取，提取不到时保留原文供 W2 人工/模型兜底；
//   * 所有结构问题都以 PlanIssue 返回，不抛异常 —— 调用方决定退出码。

import {
  findSectionRange,
  headingNumber,
  isSeparatorRow,
  parseTables,
  splitLines,
  splitTableRow,
  stripTicks,
} from './markdown.ts';
import { buildSpecLock, hashText } from './spec-lock.ts';
import {
  type CompileMissionInput,
  type DodLevel,
  MISSION_SCHEMA_VERSION,
  type MissionBacklog,
  type MissionPhase,
  type MissionPlan,
  type MissionStats,
  type OpenQuestion,
  type PlanIssue,
  type SpecScenario,
  type SpecTask,
  type TaskEvidence,
} from './types.ts';

const TASK_ID_PATTERN = /\bT\d+\.\d+\b/g;
const TASK_ID_EXACT = /^T\d+\.\d+$/;
const PHASE_HEADING = /^###\s*阶段\s*([A-Z])\s*[：:]\s*(.+?)\s*$/;

/** 默认锁定小节（AgentHub.md §3–§8 契约冻结项） */
export const DEFAULT_LOCKED_SECTIONS: readonly string[] = ['3', '4', '5', '6', '7', '8'];

/** 验收列里可能出现的命令前缀（其余反引号片段视为路径/符号，不算命令） */
const COMMAND_PREFIXES: ReadonlySet<string> = new Set([
  'uv',
  'python',
  'python3',
  'pytest',
  'pnpm',
  'npm',
  'npx',
  'node',
  'git',
  'ruff',
  'mypy',
  'cargo',
  'go',
  'make',
  'bash',
  'sh',
  'pwsh',
  'powershell',
  'docker',
  'sqlite3',
]);

const DEFAULT_PHASE_LEVELS: Readonly<Record<string, DodLevel>> = {
  A: 'S',
  B: 'S',
  C: 'S',
  D: 'S',
  E: 'M',
  F: 'M',
  G: 'S',
};

export function compileMissionPlan(input: CompileMissionInput): MissionPlan {
  const lines = splitLines(input.specText);
  const issues: PlanIssue[] = [];
  const version = parseSpecVersion(input.specText);
  const { tasks, phases } = parseSpecTasks(lines, issues);
  const scenarios = parseScenarios(lines);
  const openQuestions =
    input.decisionsText !== undefined ? parseOpenQuestions(input.decisionsText) : [];
  if (input.changelogText !== undefined) applyChangelog(tasks, input.changelogText, issues);
  applyDodLevels(tasks, parseDodLevelMap(lines));
  validateTasks(tasks, phases, lines, issues);

  const lockedSectionIds = input.lockedSectionIds ?? [...DEFAULT_LOCKED_SECTIONS];
  const lockResult = buildSpecLock({
    specText: input.specText,
    specFile: input.specFile,
    version,
    lines,
    lockedSectionIds,
    tasks,
    ...(input.decisionsText !== undefined && input.decisionsFile !== undefined
      ? { decisionsText: input.decisionsText, decisionsFile: input.decisionsFile }
      : {}),
    ...(input.changelogText !== undefined && input.changelogFile !== undefined
      ? { changelogText: input.changelogText, changelogFile: input.changelogFile }
      : {}),
  });
  for (const id of lockResult.missingSections) {
    issues.push({
      level: 'warn',
      code: 'E_LOCKED_SECTION_MISSING',
      message: `锁定小节 §${id} 未在规格中找到`,
    });
  }

  const backlog: MissionBacklog = {
    schemaVersion: MISSION_SCHEMA_VERSION,
    generatedAt: (input.now ?? new Date()).toISOString(),
    spec: {
      file: input.specFile,
      version,
      hash: hashText(input.specText),
    },
    decisions:
      input.decisionsText !== undefined && input.decisionsFile !== undefined
        ? { file: input.decisionsFile, hash: hashText(input.decisionsText) }
        : null,
    changelog:
      input.changelogText !== undefined && input.changelogFile !== undefined
        ? { file: input.changelogFile, hash: hashText(input.changelogText) }
        : null,
    phases,
    tasks,
    scenarios,
    openQuestions,
    stats: computeStats(tasks, phases),
  };

  return {
    ok: issues.every((i) => i.level !== 'error'),
    issues,
    backlog,
    lock: lockResult.lock,
  };
}

/** 从首行附近的 `（v1.2 基线）` / `(v1.2)` 提取版本；取不到返回 unknown */
export function parseSpecVersion(text: string): string {
  const head = splitLines(text).slice(0, 12).join('\n');
  const m = /[（(]\s*v(\d+\.\d+(?:\.\d+)?)[^）)]*[）)]/i.exec(head);
  return m?.[1] ?? 'unknown';
}

function parseSpecTasks(
  lines: readonly string[],
  issues: PlanIssue[],
): { tasks: SpecTask[]; phases: MissionPhase[] } {
  const range = findSectionRange(lines, (l) => /^##\s+15\./.test(l.trim()));
  if (range === null) {
    issues.push({
      level: 'error',
      code: 'E_SPEC_SECTION_MISSING',
      message: '未找到 §15 任务 DAG（期望二级标题 "## 15. ..."）',
    });
    return { tasks: [], phases: [] };
  }

  const tasks: SpecTask[] = [];
  const phaseOrder: string[] = [];
  const phaseTitles = new Map<string, string>();
  let currentPhase: string | null = null;
  let inTable = false;

  for (let i = range.start; i < range.end; i += 1) {
    const line = lines[i] ?? '';
    const phaseMatch = PHASE_HEADING.exec(line.trim());
    if (phaseMatch !== null) {
      currentPhase = phaseMatch[1] ?? '';
      const title = (phaseMatch[2] ?? '').trim();
      phaseTitles.set(currentPhase, title);
      if (!phaseOrder.includes(currentPhase)) phaseOrder.push(currentPhase);
      inTable = false;
      continue;
    }
    const cells = splitTableRow(line);
    if (cells === null) {
      inTable = false;
      continue;
    }
    if (isSeparatorRow(cells)) continue;
    if ((cells[0] ?? '').trim().toLowerCase() === 'id') {
      inTable = true;
      continue;
    }
    if (!inTable || currentPhase === null) continue;
    const id = (cells[0] ?? '').trim();
    if (!TASK_ID_EXACT.test(id)) continue;
    if (cells.length < 4) {
      issues.push({
        level: 'warn',
        code: 'E_TASK_ROW_INCOMPLETE',
        message: `任务 ${id} 的表格列不足 4 列，交付/验收可能缺失`,
        taskId: id,
      });
    }
    const deliverablesRaw = (cells[2] ?? '').trim();
    const acceptanceRaw = (cells[3] ?? '').trim();
    tasks.push({
      id,
      phase: currentPhase,
      phaseTitle: phaseTitles.get(currentPhase) ?? '',
      deps: extractTaskIds(cells[1] ?? ''),
      deliverablesRaw,
      deliverables: splitDeliverables(deliverablesRaw),
      acceptanceRaw,
      acceptanceCommands: extractCommands(acceptanceRaw),
      dodLevel: 'S',
      status: 'pending',
      specLine: i + 1,
    });
  }

  const phases: MissionPhase[] = phaseOrder.map((id) => ({
    id,
    title: phaseTitles.get(id) ?? '',
    tasks: tasks.filter((t) => t.phase === id).map((t) => t.id),
  }));
  return { tasks, phases };
}

function extractTaskIds(cell: string): string[] {
  const matches = cell.match(TASK_ID_PATTERN) ?? [];
  const out: string[] = [];
  for (const m of matches) {
    if (!out.includes(m)) out.push(m);
  }
  return out;
}

function splitDeliverables(raw: string): string[] {
  return raw
    .split('、')
    .map((s) => stripTicks(s))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 从验收列反引号片段中挑出可执行命令；挑不到时回退为「整列无中文则视为单命令」 */
export function extractCommands(raw: string): string[] {
  const spans: string[] = [];
  for (const m of raw.matchAll(/`([^`]+)`/g)) {
    const cmd = (m[1] ?? '').trim();
    if (cmd.length > 0 && isCommandLike(cmd)) spans.push(cmd);
  }
  const unique: string[] = [];
  for (const cmd of spans) {
    if (!unique.includes(cmd)) unique.push(cmd);
  }
  if (unique.length > 0) return unique;
  const trimmed = raw.trim();
  // 有反引号说明是「符号/路径清单」而非裸命令，不再回退
  if (raw.includes('`')) return [];
  if (trimmed.length > 0 && !/[\u4e00-\u9fff]/.test(trimmed) && !trimmed.includes('、')) {
    return [trimmed];
  }
  return [];
}

function isCommandLike(span: string): boolean {
  const first = span.split(/\s+/)[0] ?? '';
  return COMMAND_PREFIXES.has(first);
}

function parseScenarios(lines: readonly string[]): SpecScenario[] {
  const range = findSectionRange(lines, (l) => /^##\s+17\./.test(l.trim()));
  if (range === null) return [];
  const out: SpecScenario[] = [];
  for (let i = range.start; i < range.end; i += 1) {
    const m = /^(\d+)\.\s+\*\*(.+?)\*\*/.exec((lines[i] ?? '').trim());
    if (m === null) continue;
    out.push({ id: Number(m[1] ?? '0'), title: (m[2] ?? '').trim() });
  }
  return out;
}

function parseOpenQuestions(decisionsText: string): OpenQuestion[] {
  const lines = splitLines(decisionsText);
  const range = findSectionRange(lines, (l) => headingNumber(l) === '3' && /待确认/.test(l));
  if (range === null) return [];
  const tables = parseTables(lines.slice(range.start, range.end));
  const out: OpenQuestion[] = [];
  for (const table of tables) {
    if (!table.header.some((h) => h.includes('问题'))) continue;
    for (const row of table.rows) {
      const id = (row.cells[0] ?? '').trim();
      if (!/^Q\d+$/.test(id)) continue;
      out.push({
        id,
        question: stripTicks(row.cells[1] ?? ''),
        blockingTasks: extractTaskIds(row.cells[2] ?? ''),
      });
    }
  }
  return out;
}

function applyChangelog(tasks: SpecTask[], text: string, issues: PlanIssue[]): void {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const lines = splitLines(text);
  for (const line of lines) {
    const cells = readChangelogRow(line);
    if (cells === null) continue;
    const id = (cells[0] ?? '').trim();
    if (!TASK_ID_EXACT.test(id)) continue;
    const task = byId.get(id);
    if (task === undefined) {
      issues.push({
        level: 'warn',
        code: 'E_CHANGELOG_UNKNOWN_TASK',
        message: `CHANGELOG 记录的任务 ${id} 不在规格任务表中`,
        taskId: id,
      });
      continue;
    }
    if (cells.length < 4) continue;
    const result = cells[3] ?? '';
    const passed = /通过|pass(?:ed)?|✅/i.test(result);
    const evidence: TaskEvidence = {
      date: cells[1] ?? '',
      acceptance: cells[2] ?? '',
      result,
      note: cells[4] ?? '',
    };
    task.status = passed ? 'done' : 'pending';
    task.evidence = evidence;
  }
}

function readChangelogRow(line: string): string[] | null {
  const cells = splitTableRow(line);
  if (cells !== null) return cells;
  const trimmed = line.trim();
  if (!/^T\d+\.\d+\s*\|/.test(trimmed)) return null;
  return trimmed.split('|').map((c) => c.trim());
}

/** §16.3 分级严格度表 → 阶段 → DoD 级别 */
function parseDodLevelMap(lines: readonly string[]): Map<string, DodLevel> {
  const levels = new Map<string, DodLevel>();
  const range = findSectionRange(lines, (l) => /^###\s*16\.3/.test(l.trim()));
  if (range === null) return levels;
  const tables = parseTables(lines.slice(range.start, range.end));
  for (const table of tables) {
    if (!table.header.some((h) => h.includes('级别'))) continue;
    for (const row of table.rows) {
      const levelMatch = /^([SML])\b/.exec((row.cells[0] ?? '').trim());
      const phaseMatch = /阶段\s*([A-G])\s*[–—\-~至]\s*([A-G])/.exec(row.cells[1] ?? '');
      if (levelMatch === null || phaseMatch === null) continue;
      const level = levelMatch[1];
      if (level !== 'S' && level !== 'M' && level !== 'L') continue;
      const from = (phaseMatch[1] ?? 'A').charCodeAt(0);
      const to = (phaseMatch[2] ?? 'A').charCodeAt(0);
      for (let code = from; code <= to; code += 1) {
        levels.set(String.fromCharCode(code), level);
      }
    }
  }
  return levels;
}

function applyDodLevels(tasks: SpecTask[], levels: Map<string, DodLevel>): void {
  for (const task of tasks) {
    if (isUiOnlyTask(task.deliverables)) {
      task.dodLevel = 'L';
      continue;
    }
    task.dodLevel = levels.get(task.phase) ?? DEFAULT_PHASE_LEVELS[task.phase] ?? 'S';
  }
}

function isUiOnlyTask(deliverables: readonly string[]): boolean {
  if (deliverables.length === 0) return false;
  return deliverables.every((d) =>
    /(?:^|\/)(?:static\/|.*\.html$|.*\.md$|_template|resources\/prompts)/.test(d),
  );
}

function validateTasks(
  tasks: readonly SpecTask[],
  phases: readonly MissionPhase[],
  lines: readonly string[],
  issues: PlanIssue[],
): void {
  if (tasks.length === 0) {
    issues.push({
      level: 'error',
      code: 'E_NO_TASKS',
      message: '§15 未解析出任何任务（检查表格是否为 "| ID | 依赖 | 交付 | 验收命令 |" 形态）',
    });
    return;
  }

  const byId = new Map<string, SpecTask>();
  for (const task of tasks) {
    if (byId.has(task.id)) {
      issues.push({
        level: 'error',
        code: 'E_TASK_DUPLICATE',
        message: `任务 ${task.id} 重复定义（行 ${task.specLine}）`,
        taskId: task.id,
      });
      continue;
    }
    byId.set(task.id, task);
  }

  const phaseIndex = new Map(phases.map((p, idx) => [p.id, idx]));
  for (const task of tasks) {
    for (const dep of task.deps) {
      if (dep === task.id) {
        issues.push({
          level: 'error',
          code: 'E_DEP_SELF',
          message: `任务 ${task.id} 依赖自身`,
          taskId: task.id,
        });
        continue;
      }
      const depTask = byId.get(dep);
      if (depTask === undefined) {
        issues.push({
          level: 'error',
          code: 'E_DEP_UNKNOWN',
          message: `任务 ${task.id} 依赖不存在的 ${dep}`,
          taskId: task.id,
        });
        continue;
      }
      const depPhase = phaseIndex.get(depTask.phase) ?? 0;
      const ownPhase = phaseIndex.get(task.phase) ?? 0;
      if (depPhase > ownPhase) {
        issues.push({
          level: 'warn',
          code: 'E_PHASE_ORDER',
          message: `任务 ${task.id}（阶段 ${task.phase}）依赖后续阶段任务 ${dep}（阶段 ${depTask.phase}）`,
          taskId: task.id,
        });
      }
    }
  }

  const cycle = findDependencyCycle(tasks, byId);
  if (cycle !== null) {
    issues.push({
      level: 'error',
      code: 'E_DEP_CYCLE',
      message: `依赖成环：${cycle.join(' → ')}`,
    });
  }

  const declared = /总计\s*\*\*(\d+)\s*个任务\*\*/.exec(lines.join('\n'));
  if (declared !== null) {
    const expected = Number(declared[1]);
    if (Number.isFinite(expected) && expected !== tasks.length) {
      issues.push({
        level: 'warn',
        code: 'E_COUNT_MISMATCH',
        message: `规格声明总计 ${expected} 个任务，实际解析 ${tasks.length} 个`,
      });
    }
  }
}

function findDependencyCycle(
  tasks: readonly SpecTask[],
  byId: ReadonlyMap<string, SpecTask>,
): string[] | null {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    const s = state.get(id) ?? 0;
    if (s === 1) {
      const idx = stack.indexOf(id);
      return [...stack.slice(idx >= 0 ? idx : 0), id];
    }
    if (s === 2) return null;
    state.set(id, 1);
    stack.push(id);
    const task = byId.get(id);
    for (const dep of task?.deps ?? []) {
      if (!byId.has(dep)) continue;
      const found = visit(dep);
      if (found !== null) return found;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const task of tasks) {
    const found = visit(task.id);
    if (found !== null) return found;
  }
  return null;
}

function computeStats(tasks: readonly SpecTask[], phases: readonly MissionPhase[]): MissionStats {
  const done = tasks.filter((t) => t.status === 'done').length;
  const byPhase: Record<string, number> = {};
  for (const phase of phases) byPhase[phase.id] = phase.tasks.length;
  return {
    total: tasks.length,
    done,
    pending: tasks.length - done,
    byPhase,
  };
}
