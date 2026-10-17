// ADR-0085 / P2-2：workflow-templates 单元测试
import type { AgentStage } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { renderWorkflowTemplate } from './workflow-templates.ts';

describe('workflow-templates / renderWorkflowTemplate', () => {
  const STAGES: AgentStage[] = ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'];

  it('renders a non-empty template for every AgentStage', () => {
    for (const stage of STAGES) {
      const out = renderWorkflowTemplate(stage);
      expect(out.text.length).toBeGreaterThan(20);
      expect(out.name).toBe(`workflow.${stage}`);
    }
  });

  it('caps template text at 300 chars (MAX_TEMPLATE_CHARS)', () => {
    for (const stage of STAGES) {
      const out = renderWorkflowTemplate(stage);
      expect(out.text.length).toBeLessThanOrEqual(300);
    }
  });

  it('implement template mentions read-first rule', () => {
    const out = renderWorkflowTemplate('implement');
    expect(out.text).toContain('read_file');
  });

  it('verify template mentions run_command + finish_run', () => {
    const out = renderWorkflowTemplate('verify');
    expect(out.text).toContain('run_command');
    expect(out.text).toContain('finish_run');
  });

  it('cleanup template mentions git_status + finish_run', () => {
    const out = renderWorkflowTemplate('cleanup');
    expect(out.text).toContain('git_status');
    expect(out.text).toContain('finish_run');
  });
});
