import { describe, expect, it } from 'vitest';
import {
  buildAskCard,
  buildLauncherCard,
  buildPermissionCard,
  buildProgressCard,
  buildResultCard,
} from './cards.ts';

describe('cards', () => {
  it('启动卡包含项目选项与提交表单', () => {
    const card = buildLauncherCard({
      projects: [{ alias: 'codel', label: 'codeL', workspaceRoot: 'D:/codeL' }],
      defaultAlias: 'codel',
    });
    const text = JSON.stringify(card);
    expect(text).toContain('codel');
    expect(text).toContain('launcher.submit');
    expect(text).toContain('select_static');
  });

  it('ask 卡片携带 requestId 和选项按钮', () => {
    const card = buildAskCard({
      requestId: 'h-1',
      sessionTitle: '测试会话',
      runId: 'r-1',
      questions: [
        {
          header: '包管理器',
          question: '选哪个？',
          multiSelect: false,
          options: [
            { label: 'pnpm', description: '快' },
            { label: 'npm', description: '稳' },
          ],
        },
      ],
      answered: {},
      expiresAt: null,
    });
    const text = JSON.stringify(card);
    expect(text).toContain('h-1');
    expect(text).toContain('ask.answer');
    expect(text).toContain('pnpm');
  });

  it('critical 权限不提供本会话允许按钮', () => {
    const card = buildPermissionCard({
      requestId: 'p-1',
      summary: '[destructive] run_command: rm -rf',
      allowSessionScope: true,
      pending: {
        requestId: 'p-1',
        sessionId: 's-1',
        runId: 'r-1',
        summary: 'rm -rf',
        createdAt: new Date().toISOString(),
        detail: { toolName: 'run_command', tier: 'destructive', requiresReview: true },
      },
    });
    const text = JSON.stringify(card);
    expect(text).toContain('仅本次允许');
    expect(text).not.toContain('allow_session');
  });

  it('普通权限：可开宽范围按钮 + 拒绝原因输入', () => {
    const card = buildPermissionCard({
      requestId: 'p-2',
      summary: 'write_file: src/a.ts',
      allowSessionScope: true,
      allowBroadScope: true,
      pending: {
        requestId: 'p-2',
        sessionId: 's-1',
        runId: 'r-1',
        summary: 'write_file',
        createdAt: new Date().toISOString(),
        detail: { toolName: 'write_file', tier: 'write' },
      },
    });
    const text = JSON.stringify(card);
    expect(text).toContain('allow_run');
    expect(text).toContain('allow_project');
    expect(text).toContain('allow_global');
    expect(text).toContain('"reason"');
  });

  it('进度卡 running 时展示流式摘要', () => {
    const card = buildProgressCard({
      sessionId: 's-1',
      title: '测试',
      workspace: 'D:/codeL',
      status: 'running',
      lines: ['▶ 开始运行'],
      streamText: '正在生成第一段内容',
      running: true,
    });
    const text = JSON.stringify(card);
    expect(text).toContain('生成中');
    expect(text).toContain('正在生成第一段内容');
  });

  it('进度卡 running 时展示思考内容', () => {
    const card = buildProgressCard({
      sessionId: 's-1',
      title: '测试',
      workspace: 'D:/codeL',
      status: 'running',
      lines: ['▶ 开始运行'],
      streamThinking: '先读一下入口文件，判断依赖关系',
      running: true,
    });
    const text = JSON.stringify(card);
    expect(text).toContain('思考中');
    expect(text).toContain('判断依赖关系');
  });

  it('上下文按「当前/上限 tokens」展示（与桌面右栏一致）', () => {
    const card = buildProgressCard({
      sessionId: 's-1',
      title: '测试',
      workspace: 'D:/codeL',
      status: 'running',
      lines: ['▶ 开始运行'],
      context: { used: 12_300, total: 128_000 },
      running: true,
    });
    const text = JSON.stringify(card);
    expect(text).toContain('上下文 12k / 128k tokens');
    expect(text).toContain('9.6%');
  });

  it('结束后的进度卡只保留会话与按钮', () => {
    const card = buildProgressCard({
      sessionId: 's-1',
      title: '测试',
      workspace: 'D:/codeL',
      status: 'completed',
      lines: ['▶ 开始运行', '☑ 待办 2/3', '🔐 等待权限审批'],
      context: { used: 12_300, total: 128_000 },
      running: false,
    });
    const text = JSON.stringify(card);
    expect(text).toContain('任务已结束');
    expect(text).toContain('会话：');
    expect(text).toContain('导出完整记录');
    expect(text).not.toContain('开始运行');
    expect(text).not.toContain('等待权限审批');
    expect(text).not.toContain('上下文');
  });

  it('运行中的进度卡不带「导出完整记录」，也不显示预算/费用', () => {
    const card = buildProgressCard({
      sessionId: 's-1',
      title: '测试',
      workspace: 'D:/codeL',
      status: 'running',
      lines: ['▶ 开始运行'],
      running: true,
    });
    const text = JSON.stringify(card);
    expect(text).toContain('任务进行中');
    expect(text).toContain('停止运行');
    expect(text).not.toContain('导出完整记录');
    expect(text).not.toContain('新会话');
    expect(text).not.toContain('$');
    expect(text).toContain('"size":"small"');
  });

  it('结果卡：思考放在折叠面板里，正文 markdown 原样输出', () => {
    const card = buildResultCard({
      sessionTitle: '测试会话',
      thinking: '先看入口，再定位依赖',
      content: '## 结论\n\n改这里就行',
    });
    const text = JSON.stringify(card);
    expect(text).toContain('collapsible_panel');
    expect(text).toContain('"expanded":false');
    expect(text).toContain('思考过程（10 字，点开查看）');
    expect(text).toContain('## 结论');
  });
});
