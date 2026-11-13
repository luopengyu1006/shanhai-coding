// DeepSeek Harness 式 Skills —— 模型可调用的 `skill` 工具
//
//   list：列出当前可用 skill（name + description），用于目录未被注入时的自发现
//   load：按 name 加载某个 skill 的完整指令正文（渐进披露的第二步）
//
// §3.2 DI：Skills 数据源通过 ctx.services.skills（contracts 的 SkillServiceHandle）
//   注入；未装配时按 §0.4 显式报 service_unavailable，不静默返回空。

import {
  err,
  ok,
  type Result,
  type SkillCatalogEntry,
  type SkillLoadResult,
  type SkillServiceHandle,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import { emptyMeta, makeManifest, mkToolError, withToolError } from './manifest.ts';

export type SkillToolAction = 'list' | 'load';

export interface SkillToolInput {
  action: SkillToolAction;
  name?: string;
}

export interface SkillToolOutput {
  action: SkillToolAction;
  /** 给模型直接消费的文本 */
  text: string;
  skills?: Array<{ name: string; description: string }>;
  skill?: SkillLoadResult;
  meta: ReturnType<typeof emptyMeta>;
}

function getSkillService(ctx: {
  services: { skills?: SkillServiceHandle };
}): SkillServiceHandle | null {
  const svc = ctx.services.skills;
  if (svc && typeof svc === 'object' && typeof svc.list === 'function') return svc;
  return null;
}

function renderSkillList(list: readonly SkillCatalogEntry[]): string {
  const visible = list.filter((s) => s.disableModelInvocation !== true);
  if (visible.length === 0) {
    return '当前没有模型可调用的 skill。可把 SKILL.md 放到 ~/.dsh/skills/ 或 <workspace>/.dsh/skills/ 后重载，并在「设置 → 技能」中激活。';
  }
  const lines = [`可用 skills（${visible.length}）：`];
  for (const s of [...visible].sort((a, b) => a.name.localeCompare(b.name))) {
    lines.push(`- ${s.name}: ${s.description}`);
  }
  return lines.join('\n');
}

function renderLoadedSkill(skill: SkillLoadResult): string {
  const lines = [`# Skill: ${skill.name} (${skill.displayName})`, skill.description];
  if (skill.whenToUse) {
    lines.push(`适用场景: ${skill.whenToUse}`);
  }
  if (skill.allowedTools && skill.allowedTools.length > 0) {
    lines.push(`推荐/允许工具: ${skill.allowedTools.join(', ')}`);
  }
  if (skill.whenNotToUse) {
    lines.push(`不适用场景: ${skill.whenNotToUse}`);
  }
  lines.push(`来源: ${skill.source}`, '', skill.instructions.trim());
  if (skill.directory && skill.resources && skill.resources.length > 0) {
    lines.push('', '## 资源文件（相对技能目录）', `技能目录: ${skill.directory}`);
    for (const r of skill.resources) {
      lines.push(`- ${r}`);
    }
    lines.push('需要时用 read_file 读取 `<技能目录>/<相对路径>`。');
  }
  return lines.join('\n');
}

export const skillTool: Tool<SkillToolInput, SkillToolOutput> = {
  manifest: makeManifest({
    name: 'skill',
    title: 'Load Skill',
    description:
      '列出或按名加载可用 skill 的完整指令。任务与某个 skill 的描述匹配时，先 load 再按指令执行。需要沉淀可复用工作流时用 create_skill。',
    whenToUse: [
      'system 的 <available_skills> 中有匹配当前任务的 skill',
      '需要复用项目约定的固定工作流（提交规范 / 发布流程 / 代码审查清单）',
    ].join('；'),
    whenNotToUse: '没有匹配 skill 时不要为了“看看”而调用；普通文件操作直接用 fs 工具',
    permission: 'read',
    // 步骤 1：本工具不直接读写文件，而是委托 ctx.services.skills（已装配的
    //   skills loader）完成。声明 in_process 让 Guard 明确「语义已知且只读」，
    //   「读取 skill」因此永不弹窗——读操作不需要用户授权。
    //   注意不能声明成 read $home/.dsh/skills：那会命中越界判定反而弹窗。
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'],
    tags: ['skill'],
    concurrencySafe: true,
    // P1-8：skill 工具的全部数据来自 ctx.services.skills，未装配时无法工作 → 硬依赖
    requiredCapabilities: ['skills'],
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['action'],
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'load'],
          description: 'list = 列出可用 skill；load = 加载指定 skill 的完整指令',
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'load 时的 skill 名（kebab-case，例如 pdf-processing）',
        },
      },
    },
    examples: [
      { description: '查看有哪些 skill', input: { action: 'list' } },
      {
        description: '加载 pdf-processing skill',
        input: { action: 'load', name: 'pdf-processing' },
      },
    ],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const action = raw['action'];
    if (action !== 'list' && action !== 'load') {
      return err(new ToolValidationError({ message: 'action must be "list" or "load"' }));
    }
    if (action === 'load') {
      const name = raw['name'];
      if (typeof name !== 'string' || name.trim().length === 0) {
        return err(new ToolValidationError({ message: 'name is required when action="load"' }));
      }
      return ok({ action, name: name.trim() });
    }
    return ok({ action });
  },

  async execute(input, ctx): Promise<Result<SkillToolOutput>> {
    const svc = getSkillService(ctx);
    if (svc === null) {
      return err(
        withToolError(
          new ToolExecutionError({ message: 'skills service not available' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'Skills service is not configured in this runtime',
            retryable: false,
            nextAction: 'Proceed without skill, or ask the user to configure skills',
          }),
        ),
      );
    }

    if (input.action === 'list') {
      const list = svc.list().filter((s) => s.disableModelInvocation !== true);
      return ok({
        action: 'list',
        text: renderSkillList(list),
        skills: list.map((s) => ({ name: s.name, description: s.description })),
        meta: emptyMeta(),
      });
    }

    const name = input.name ?? '';
    const skill = svc.load(name);
    if (skill === null) {
      const available = svc
        .list()
        .map((s) => s.name)
        .join(', ');
      // §19 M4-09 修复：未激活 / 已禁用的 skill 不再能被模型加载
      return err(
        withToolError(
          new ToolExecutionError({ message: `skill not available: ${name}` }),
          mkToolError({
            toolErrorCode: 'resource_not_found',
            message: `skill "${name}" is not available (not activated or disabled)`,
            retryable: false,
            nextAction:
              available.length > 0
                ? `Call skill with action="list" to see available skills (${available}); ask the user to activate "${name}" in Settings > Skills if it is missing`
                : `Ask the user to activate "${name}" in Settings > Skills`,
            details: { name },
          }),
        ),
      );
    }

    // DSH disable-model-invocation: true → 只能由用户用 /<name> 手动触发
    if (skill.disableModelInvocation === true) {
      return err(
        withToolError(
          new ToolExecutionError({ message: `skill is user-invocation only: ${name}` }),
          mkToolError({
            toolErrorCode: 'permission_denied',
            message: `skill "${name}" is marked disable-model-invocation and can only be invoked by the user`,
            retryable: false,
            nextAction: `Ask the user to run /${name}`,
            details: { name },
          }),
        ),
      );
    }

    return ok({
      action: 'load',
      text: renderLoadedSkill(skill),
      skill,
      meta: emptyMeta(),
    });
  },
};
