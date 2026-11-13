// DeepSeek Harness 兼容的 Skills 发现 / 解析测试
//
//   覆盖：
//     1) 单文件布局 `<name>.md` 与目录布局 `<name>/SKILL.md` 并存
//     2) 标准 frontmatter：displayName 可省、allowed-tools（kebab）、块标量 description、引号冒号
//     3) 多目录优先级（后扫描覆盖先扫描）+ overridden 诊断
//     4) 坏文件产生诊断而不是静默丢弃
//     5) reload 发现新增文件
//     6) defaultDshSearchDirs 顺序（低 → 高优先级）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  defaultDshSearchDirs,
  InMemorySkillsFileSystem,
  SkillsLoaderRuntime,
} from './skills-loader-runtime.ts';

const projectDir = '/skills/project';
const userDir = '/skills/user';

function makeRuntime(files: Record<string, string>): {
  rt: SkillsLoaderRuntime;
  fs: InMemorySkillsFileSystem;
} {
  const entries: Record<string, { kind: 'file' | 'dir'; content?: string }> = {
    [projectDir]: { kind: 'dir' },
    [userDir]: { kind: 'dir' },
  };
  for (const [p, content] of Object.entries(files)) {
    const normalized = p.replace(/\\/g, '/');
    // 自动补父目录，便于单文件布局
    const parent = normalized.slice(0, normalized.lastIndexOf('/'));
    if (parent.length > 0) entries[parent] = { kind: 'dir' };
    entries[normalized] = { kind: 'file', content };
  }
  const fs = new InMemorySkillsFileSystem(entries);
  const rt = new SkillsLoaderRuntime({
    searchDirs: [
      { path: userDir, origin: 'user' },
      { path: projectDir, origin: 'user' },
    ],
    fs,
  });
  return { rt, fs };
}

describe('Skills discovery · DeepSeek Harness 兼容', () => {
  it('支持单文件 <name>.md 与目录式 <name>/SKILL.md', async () => {
    const { rt } = makeRuntime({
      [`${projectDir}/quick-note.md`]: [
        '---',
        'name: quick-note',
        'description: 单文件 skill',
        '---',
        '按这个流程做。',
      ].join('\n'),
      [`${projectDir}/pdf/SKILL.md`]: [
        '---',
        'name: pdf',
        'description: PDF 处理',
        '---',
        'PDF 正文。',
      ].join('\n'),
    });
    await rt.scan();
    // §19 M4-09 修复：list() 只返「已激活」；发现语义断言用 listAll()
    const names = rt
      .listAll()
      .map((s) => s.name)
      .sort();
    expect(names).toEqual(['pdf', 'quick-note']);
    expect(rt.loadForUser('quick-note')?.instructions).toBe('按这个流程做。');
    expect(rt.loadForUser('pdf')?.source).toContain('SKILL.md');
  });

  it('displayName 可省略；allowed-tools / 引号冒号 / 块标量 description 正确解析', async () => {
    const { rt } = makeRuntime({
      [`${userDir}/release/SKILL.md`]: [
        '---',
        'name: release',
        'description: >',
        '  发布流程：先跑测试',
        '  再打 tag',
        'allowed-tools: [read_file, run_command]',
        '---',
        '正文',
      ].join('\n'),
      [`${userDir}/style.md`]: [
        '---',
        'name: style',
        'description: "提交规范: Conventional Commits"',
        '---',
        '正文',
      ].join('\n'),
    });
    await rt.scan();
    const release = rt.loadForUser('release');
    expect(release?.displayName).toBe('release');
    expect(release?.description).toContain('发布流程：先跑测试');
    expect(release?.description).toContain('再打 tag');
    expect(release?.allowedTools).toEqual(['read_file', 'run_command']);
    expect(rt.loadForUser('style')?.description).toBe('提交规范: Conventional Commits');
  });

  it('引号内联数组：保留逗号 / 还原转义引号', async () => {
    const { rt } = makeRuntime({
      [`${userDir}/quoted/SKILL.md`]: [
        '---',
        'name: quoted',
        'description: "含 \\"引号\\" 的描述"',
        'triggers: ["a, b", "it\'s"]',
        '---',
        'body',
      ].join('\n'),
    });
    await rt.scan();
    expect(rt.loadForUser('quoted')?.description).toBe('含 "引号" 的描述');
    expect(rt.loadForUser('quoted')?.triggers).toEqual(['a, b', "it's"]);
  });

  it('后扫描目录覆盖先扫描目录，并产生 overridden 诊断', async () => {
    const { rt } = makeRuntime({
      [`${userDir}/shared/SKILL.md`]: [
        '---',
        'name: shared',
        'description: user version',
        '---',
        'user',
      ].join('\n'),
      [`${projectDir}/shared/SKILL.md`]: [
        '---',
        'name: shared',
        'description: project version',
        '---',
        'project',
      ].join('\n'),
    });
    await rt.scan();
    expect(rt.loadForUser('shared')?.description).toBe('project version');
    expect(rt.diagnostics().some((d) => d.code === 'overridden')).toBe(true);
  });

  it('坏文件产生 invalid_frontmatter 诊断而不是静默丢弃', async () => {
    const { rt } = makeRuntime({
      [`${projectDir}/broken/SKILL.md`]: '没有 front-matter 的普通文件',
    });
    await rt.scan();
    expect(rt.listAll()).toEqual([]);
    const diag = rt.diagnostics();
    expect(diag).toHaveLength(1);
    expect(diag[0]?.code).toBe('invalid_frontmatter');
    expect(diag[0]?.path).toContain('broken');
  });

  it('reload 能发现新增的 skill 文件', async () => {
    const { rt, fs } = makeRuntime({});
    await rt.scan();
    expect(rt.listAll()).toEqual([]);

    fs.setFile(
      `${projectDir}/new-skill.md`,
      ['---', 'name: new-skill', 'description: new', '---', 'body'].join('\n'),
    );
    const after = await rt.reload();
    expect(after.map((s) => s.name)).toEqual(['new-skill']);
  });

  it('解析 DSH 语义字段：whenToUse / disable-model-invocation / user-invocable', async () => {
    const { rt } = makeRuntime({
      [`${projectDir}/manual/SKILL.md`]: [
        '---',
        'name: manual',
        'description: 只能用户手动触发',
        'whenToUse: 用户明确要求时',
        'disable-model-invocation: true',
        '---',
        'body',
      ].join('\n'),
      [`${projectDir}/hidden/SKILL.md`]: [
        '---',
        'name: hidden',
        'description: 不可手动触发',
        'user-invocable: false',
        '---',
        'body',
      ].join('\n'),
      [`${projectDir}/normal/SKILL.md`]: [
        '---',
        'name: normal',
        'description: 普通技能',
        '---',
        'body',
      ].join('\n'),
    });
    await rt.scan();

    // §19 M4-09 修复：模型可见目录只含「已激活」→ 先激活再断言
    rt.activate('manual');
    rt.activate('hidden');

    // disable-model-invocation → 不进入模型可见目录
    const catalogNames = rt.catalogForInjection().map((s) => s.name);
    expect(catalogNames).not.toContain('manual');
    expect(catalogNames).toContain('hidden');
    expect(rt.loadForUser('manual')?.disableModelInvocation).toBe(true);
    expect(rt.loadForUser('manual')?.whenToUse).toBe('用户明确要求时');

    // user-invocable: false → 不注册斜杠命令
    const slashNames = rt.buildSkillSlashCommands().map((c) => c.name);
    expect(slashNames).toContain('manual');
    expect(slashNames).not.toContain('hidden');
  });

  it('目录式技能列出 references / scripts 资源文件', async () => {
    const { rt } = makeRuntime({
      [`${projectDir}/pdf/SKILL.md`]: [
        '---',
        'name: pdf',
        'description: PDF 处理',
        '---',
        '按 references/spec.md 执行',
      ].join('\n'),
      [`${projectDir}/pdf/references/spec.md`]: 'spec',
      [`${projectDir}/pdf/scripts/run.py`]: 'print(1)',
    });
    await rt.scan();
    const pdf = rt.loadForUser('pdf');
    expect(pdf?.directory).toBe(`${projectDir}/pdf`);
    expect(pdf?.resources).toEqual(['references/spec.md', 'scripts/run.py']);
    const view = rt.catalogView().find((s) => s.name === 'pdf');
    expect(view?.resourceCount).toBe(2);
  });
});

describe('defaultDshSearchDirs · DSH 目录优先级', () => {
  it('builtin 最低、<workspace>/.dsh/skills 最高，并包含用户级目录', () => {
    const dirs = defaultDshSearchDirs({
      dataDir: '/data',
      workspaceRoot: '/ws',
      homeDir: '/home/u',
    });
    expect(dirs.map((d) => d.path.replace(/\\/g, '/'))).toEqual([
      '/data/skills/builtin',
      '/home/u/.agents/skills',
      '/home/u/.dsh/skills',
      '/ws/.shanhai/skills',
      '/ws/.agents/skills',
      '/ws/.dsh/skills',
    ]);
    expect(dirs[0]?.origin).toBe('builtin');
    expect(dirs[dirs.length - 1]?.path.replace(/\\/g, '/')).toBe(
      path.join('/ws', '.dsh', 'skills').replace(/\\/g, '/'),
    );
  });
});

// 回归：Node FS adapter 的 exists 必须能识别「文件」。
//   早期实现用 readdir 判断，readdir(文件) 抛 ENOTDIR → <name>/SKILL.md 被静默跳过，
//   内存 fs 测试无法暴露。
describe('Node FS adapter · 目录式技能', () => {
  it('真实文件系统能发现 <name>/SKILL.md 并列出资源', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'dsh-skills-'));
    try {
      const skillDir = path.join(root, 'real-skill');
      mkdirSync(path.join(skillDir, 'references'), { recursive: true });
      writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        ['---', 'name: real-skill', 'description: real', '---', 'body'].join('\n'),
        'utf-8',
      );
      writeFileSync(path.join(skillDir, 'references', 'spec.md'), '# spec', 'utf-8');

      const rt = new SkillsLoaderRuntime({ searchDirs: [{ path: root, origin: 'user' }] });
      await rt.scan();
      expect(rt.listAll().map((s) => s.name)).toEqual(['real-skill']);
      expect(rt.loadForUser('real-skill')?.directory?.replace(/\\/g, '/')).toBe(
        skillDir.replace(/\\/g, '/'),
      );
      expect(rt.loadForUser('real-skill')?.resources).toEqual(['references/spec.md']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
