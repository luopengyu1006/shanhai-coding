// SPEC §9.3.4 project_verify：读 AGENTS.md 中声明的 verify 命令并顺序执行
//   - 解析 markdown 表格 "目的 | 命令"
//   - 顺序执行（每步 fail 能定位到具体命令）
//   - 默认从 cwd 找 AGENTS.md，可通过 path 覆盖
//   - 跳过危险命令（rm -rf / dd / mkfs / chmod 777）—— 通过 guard.analyzeCommand

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  err,
  ok,
  type Result,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
} from '@shanhai/contracts';
import {
  analyzeCommand,
  buildChildEnv,
  classifyUntrustedInput,
  createIsolatedHome,
} from '@shanhai/guard';
import { makeManifest } from './manifest.ts';

const execFileP = promisify(execFile);

export interface ProjectVerifyInput {
  workspaceRoot: string;
  path?: string;
  timeoutMs?: number;
  stopOnFirstFailure?: boolean;
}

export interface VerifyStepResult {
  purpose: string;
  command: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  passed: boolean;
  skipped: boolean;
  skipReason?: string;
}

export interface ProjectVerifyOutput {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  steps: VerifyStepResult[];
  agentMdPath: string;
}

interface ParsedStep {
  purpose: string;
  command: string;
}

const _AGENT_SECTION_RE = /\|[^\n]*?(?:^|\n)\|[^\n]*?(?:^|\n)\|/g;

export function parseAgentMd(md: string): ParsedStep[] {
  const lines = md.split('\n');
  const out: ParsedStep[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (!line.startsWith('|')) continue;
    if (isSeparatorRow(line)) continue;
    // 表头行的唯一可靠特征：紧随其后的是分隔行（|---|---|）。
    // 不能假设「表格第一行就是表头」——AGENTS.md 里允许直接写无表头的命令表。
    if (isSeparatorRow((lines[i + 1] ?? '').trim())) continue;
    const cells = line
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);
    if (cells.length < 2) continue;
    const purpose = cells[0] ?? '';
    const command = (cells[1] ?? '').replace(/`/g, '');
    if (!command) continue;
    out.push({ purpose, command });
  }
  return out;
}

function isSeparatorRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.includes('-') && /^[\s|:-]+$/.test(t);
}

export const projectVerifyTool: Tool<ProjectVerifyInput, ProjectVerifyOutput> = {
  manifest: makeManifest({
    name: 'project_verify',
    title: 'Project Verify',
    description: '读 AGENTS.md 中"常用命令"表，按顺序执行验证命令；失败时定位到具体命令。',
    whenToUse: '改完代码后一键跑全套验证',
    permission: 'execute',
    stages: ['verify'],
    tags: ['project', 'verify'],
    concurrencySafe: false,
    externalizesResult: false,
    cost: { tier: 'medium' },
    schema: {
      type: 'object',
      required: ['workspaceRoot'],
      properties: {
        workspaceRoot: { type: 'string' },
        path: { type: 'string' },
        timeoutMs: { type: 'number' },
        stopOnFirstFailure: { type: 'boolean' },
      },
    },
    origin: 'builtin',
  }),
  validate(input) {
    if (!input || typeof input !== 'object')
      return err(new ToolValidationError({ message: 'invalid input' }));
    const i = input as Record<string, unknown>;
    if (typeof i['workspaceRoot'] !== 'string')
      return err(new ToolValidationError({ message: 'workspaceRoot required' }));
    return ok({
      workspaceRoot: i['workspaceRoot'],
      ...(i['path'] !== undefined ? { path: i['path'] as string } : {}),
      ...(i['timeoutMs'] !== undefined ? { timeoutMs: i['timeoutMs'] as number } : {}),
      ...(i['stopOnFirstFailure'] !== undefined
        ? { stopOnFirstFailure: i['stopOnFirstFailure'] as boolean }
        : {}),
    });
  },
  async execute(input): Promise<Result<ProjectVerifyOutput>> {
    const mdPath = resolve(input.workspaceRoot, input.path ?? 'AGENTS.md');
    if (!existsSync(mdPath))
      return err(new ToolExecutionError({ message: `AGENTS.md not found: ${mdPath}` }));
    const md = readFileSync(mdPath, 'utf-8');
    const steps = parseAgentMd(md);
    const results: VerifyStepResult[] = [];
    const timeout = input.timeoutMs ?? 60_000;

    for (const step of steps) {
      const result = await runVerifyStep(step, input.workspaceRoot, timeout);
      results.push(result);
      if (!result.passed && !result.skipped && input.stopOnFirstFailure) break;
    }

    return ok({ ...summarizeSteps(results), steps: results, agentMdPath: mdPath });
  },
};

// total 统计「本次实际产出结果的步骤数」：stopOnFirstFailure 提前中断时不含未执行步骤
function summarizeSteps(results: VerifyStepResult[]): {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
} {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of results) {
    if (r.skipped) skipped += 1;
    else if (r.passed) passed += 1;
    else failed += 1;
  }
  return { total: results.length, passed, failed, skipped };
}

async function runVerifyStep(
  step: ParsedStep,
  cwd: string,
  timeout: number,
): Promise<VerifyStepResult> {
  const analysis = analyzeCommand(step.command, cwd);
  if (analysis.isDestructive) {
    return {
      purpose: step.purpose,
      command: step.command,
      exitCode: 0,
      durationMs: 0,
      stdout: '',
      stderr: '',
      passed: false,
      skipped: true,
      skipReason: `destructive command refused: ${analysis.riskFactors.join(',')}`,
    };
  }
  const start = Date.now();
  // AGENTS.md 声明的 verify 命令里可能带 install 步骤，与 run_command 走同一套判据。
  const isolated = classifyUntrustedInput(step.command).untrusted ? createIsolatedHome() : null;
  try {
    const { env } = buildChildEnv(isolated === null ? {} : { isolatedHome: isolated.path });
    const { stdout, stderr } = await execFileP(step.command, { cwd, env, timeout, shell: true });
    return {
      purpose: step.purpose,
      command: step.command,
      exitCode: 0,
      durationMs: Date.now() - start,
      stdout,
      stderr,
      passed: true,
      skipped: false,
    };
  } catch (e) {
    const err_ = e as { stdout?: string; stderr?: string; code?: number; message: string };
    return {
      purpose: step.purpose,
      command: step.command,
      exitCode: typeof err_.code === 'number' ? err_.code : 1,
      durationMs: Date.now() - start,
      stdout: err_.stdout ?? '',
      stderr: err_.stderr ?? err_.message,
      passed: false,
      skipped: false,
    };
  } finally {
    isolated?.dispose();
  }
}
