// DeepSeek Harness 式 `skill` 工具：list / load / 显式失败
import type { SkillServiceHandle, ToolExecutionContext } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { skillTool } from './skill-tools.ts';

function ctxWith(skills?: SkillServiceHandle): ToolExecutionContext {
  return { services: { skills } } as unknown as ToolExecutionContext;
}

const service: SkillServiceHandle = {
  list: () => [
    { name: 'pdf', displayName: 'PDF', description: '处理 PDF' },
    { name: 'release', displayName: 'Release', description: '发布流程' },
    {
      name: 'manual',
      displayName: 'Manual',
      description: '仅用户手动触发',
      disableModelInvocation: true,
    },
  ],
  load: (name) => {
    if (name === 'pdf') {
      return {
        name: 'pdf',
        displayName: 'PDF',
        description: '处理 PDF',
        instructions: 'PDF_INSTRUCTIONS',
        directory: '/skills/pdf',
        resources: ['references/spec.md', 'scripts/run.py'],
        source: '/skills/pdf/SKILL.md',
      };
    }
    if (name === 'manual') {
      return {
        name: 'manual',
        displayName: 'Manual',
        description: '仅用户手动触发',
        instructions: 'MANUAL_INSTRUCTIONS',
        disableModelInvocation: true,
        source: '/skills/manual/SKILL.md',
      };
    }
    return null;
  },
};

describe('skillTool', () => {
  it('validate: action 必须是 list / load；load 必须带 name', () => {
    expect(skillTool.validate({ action: 'nope' }).ok).toBe(false);
    expect(skillTool.validate({ action: 'load' }).ok).toBe(false);
    expect(skillTool.validate({ action: 'list' }).ok).toBe(true);
    expect(skillTool.validate({ action: 'load', name: 'pdf' }).ok).toBe(true);
  });

  it('list: 返回可用 skill 文本 + skills 数组（隐藏 disable-model-invocation）', async () => {
    const r = await skillTool.execute({ action: 'list' }, ctxWith(service));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.text).toContain('pdf');
    expect(r.value.text).toContain('release');
    expect(r.value.text).not.toContain('manual');
    expect(r.value.skills?.map((s) => s.name)).toEqual(['pdf', 'release']);
  });

  it('load: 返回完整 instructions + 资源文件清单', async () => {
    const r = await skillTool.execute({ action: 'load', name: 'pdf' }, ctxWith(service));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.text).toContain('PDF_INSTRUCTIONS');
    expect(r.value.text).toContain('技能目录: /skills/pdf');
    expect(r.value.text).toContain('references/spec.md');
    expect(r.value.text).toContain('scripts/run.py');
    expect(r.value.skill?.name).toBe('pdf');
  });

  it('load disable-model-invocation → permission_denied（只能用户 /<name>）', async () => {
    const r = await skillTool.execute({ action: 'load', name: 'manual' }, ctxWith(service));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const payload = (r.error as { details?: { toolError?: { toolErrorCode?: string } } }).details
      ?.toolError;
    expect(payload?.toolErrorCode).toBe('permission_denied');
  });

  it('未装配 skills service → service_unavailable（不静默）', async () => {
    const r = await skillTool.execute({ action: 'list' }, ctxWith(undefined));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const payload = (r.error as { details?: { toolError?: { toolErrorCode?: string } } }).details
      ?.toolError;
    expect(payload?.toolErrorCode).toBe('service_unavailable');
  });

  it('load 不存在的 skill → resource_not_found', async () => {
    const r = await skillTool.execute({ action: 'load', name: 'missing' }, ctxWith(service));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const payload = (r.error as { details?: { toolError?: { toolErrorCode?: string } } }).details
      ?.toolError;
    expect(payload?.toolErrorCode).toBe('resource_not_found');
  });
});
