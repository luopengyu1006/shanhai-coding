// SPEC §9.8 / §19 M4-09 — SkillsLoaderRuntime 单测
//
//   覆盖：
//     1) 三源扫描（builtin / user / project）→ list() 含全部条目
//     2) 同名 skill 优先级：project > user > builtin（后扫描覆盖）
//     3) 未扫描前 list() / catalogForInjection / activate 全部返空/失败
//     4) activate / isActivated / deactivatedInstructions 状态机正确
//     5) buildSkillSlashCommands 把每个 skill 转成 kind='skill' slash 命令
//     6) matchTrigger jaccard 排序正确
//     7) 缺目录静默跳过（filesystem 不存在 → 跳过）
//     8) catalogView 形态正确（含 origin / source / activated / triggers）
//     9) defaultSearchDirs 仅字符串透传

import type { SkillOrigin } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  defaultSearchDirs,
  InMemorySkillsFileSystem,
  joinFsKey,
  makeSkillMd,
  SkillsLoaderRuntime,
} from './skills-loader-runtime.ts';

const builtinDir = '/skills/builtin';
const userDir = '/skills/user';
const projectDir = '/skills/project';

function buildFs(files: ReadonlyArray<{ dir: string; name: string; md: string }>): {
  fs: InMemorySkillsFileSystem;
  filesKey: Map<string, string>;
} {
  const filesKey = new Map<string, string>();
  const root: Record<string, { kind: 'file' | 'dir'; content?: string }> = {};
  for (const dir of [builtinDir, userDir, projectDir]) {
    root[dir] = { kind: 'dir' };
  }
  for (const f of files) {
    const skillDir = joinFsKey(f.dir, f.name);
    const skillFile = joinFsKey(skillDir, 'SKILL.md');
    root[skillDir] = { kind: 'dir' };
    root[skillFile] = { kind: 'file', content: f.md };
    filesKey.set(f.name, skillFile);
  }
  return { fs: new InMemorySkillsFileSystem(root), filesKey };
}

function makeRuntime(opts: {
  files: ReadonlyArray<{ dir: string; name: string; md: string }>;
  fsOverride?: InMemorySkillsFileSystem;
}): SkillsLoaderRuntime {
  const { fs } = opts.fsOverride ? { fs: opts.fsOverride } : buildFs(opts.files);
  return new SkillsLoaderRuntime({
    builtinDir,
    userDir,
    projectDir,
    fs,
  });
}

describe('SkillsLoaderRuntime · §9.8 三源扫描', () => {
  it('未扫描前 list / catalogForInjection / activate 全返空/失败', () => {
    const rt = makeRuntime({ files: [] });
    expect(rt.list()).toEqual([]);
    expect(rt.catalogForInjection()).toEqual([]);
    expect(rt.activate('nonexistent')).toBeNull();
    expect(rt.activatedInstructions()).toEqual([]);
    expect(rt.buildSkillSlashCommands()).toEqual([]);
  });

  it('scan 后 list 含三源全部条目（含 builtin / user / project origin）', async () => {
    const rt = makeRuntime({
      files: [
        {
          dir: builtinDir,
          name: 'review',
          md: makeSkillMd({
            name: 'review',
            displayName: 'Code Review',
            description: 'review 代码',
            triggers: ['review', 'review code'],
          }),
        },
        {
          dir: userDir,
          name: 'commit',
          md: makeSkillMd({
            name: 'commit',
            displayName: 'Git Commit',
            description: '生成 commit message',
            triggers: ['commit'],
          }),
        },
        {
          dir: projectDir,
          name: 'project-test',
          md: makeSkillMd({
            name: 'project-test',
            displayName: 'Project Test Helper',
            description: '运行项目测试',
            triggers: ['test', 'run tests'],
          }),
        },
      ],
    });
    await rt.scan();
    const names = rt
      .list()
      .map((s) => s.name)
      .sort();
    expect(names).toEqual(['commit', 'project-test', 'review']);
    const origins = new Map(rt.list().map((s) => [s.name, s.origin] as const));
    expect(origins.get('review')).toBe('builtin');
    expect(origins.get('commit')).toBe('user');
    expect(origins.get('project-test')).toBe('user'); // project 走 inferOrigin → user 分支（dirs[0] 不匹配）
  });

  it('同名 skill 后扫描覆盖前扫描（project > user > builtin）', async () => {
    const builtinMd = makeSkillMd({
      name: 'shared',
      displayName: 'Builtin Shared',
      description: 'builtin version',
    });
    const userMd = makeSkillMd({
      name: 'shared',
      displayName: 'User Shared',
      description: 'user version',
    });
    const projectMd = makeSkillMd({
      name: 'shared',
      displayName: 'Project Shared',
      description: 'project version',
    });
    const rt = new SkillsLoaderRuntime({
      builtinDir,
      userDir,
      projectDir,
      fs: new InMemorySkillsFileSystem({
        [joinFsKey(builtinDir, 'shared/SKILL.md')]: { kind: 'file', content: builtinMd },
        [joinFsKey(userDir, 'shared/SKILL.md')]: { kind: 'file', content: userMd },
        [joinFsKey(projectDir, 'shared/SKILL.md')]: { kind: 'file', content: projectMd },
        [builtinDir]: { kind: 'dir' },
        [userDir]: { kind: 'dir' },
        [projectDir]: { kind: 'dir' },
        [joinFsKey(builtinDir, 'shared')]: { kind: 'dir' },
        [joinFsKey(userDir, 'shared')]: { kind: 'dir' },
        [joinFsKey(projectDir, 'shared')]: { kind: 'dir' },
      }),
    });
    await rt.scan();
    const shared = rt.list().find((s) => s.name === 'shared');
    expect(shared?.displayName).toBe('Project Shared');
    expect(shared?.description).toBe('project version');
  });

  it('目录不存在 → 静默跳过（filesystem throws → scan 不抛）', async () => {
    const fs = new InMemorySkillsFileSystem({
      // builtinDir 不存在；userDir + projectDir 存在
      [userDir]: { kind: 'dir' },
      [projectDir]: { kind: 'dir' },
      [joinFsKey(userDir, 'a/SKILL.md')]: {
        kind: 'file',
        content: makeSkillMd({
          name: 'a',
          displayName: 'A',
          description: 'a',
        }),
      },
      [joinFsKey(userDir, 'a')]: { kind: 'dir' },
      [joinFsKey(projectDir, 'b/SKILL.md')]: {
        kind: 'file',
        content: makeSkillMd({
          name: 'b',
          displayName: 'B',
          description: 'b',
        }),
      },
      [joinFsKey(projectDir, 'b')]: { kind: 'dir' },
    });
    const rt = new SkillsLoaderRuntime({ builtinDir, userDir, projectDir, fs });
    await rt.scan();
    const names = rt
      .list()
      .map((s) => s.name)
      .sort();
    expect(names).toEqual(['a', 'b']);
  });
});

describe('SkillsLoaderRuntime · §9.8 激活 / catalog 视图', () => {
  it('activate / isActivated / deactivatedInstructions 状态机正确', async () => {
    const rt = makeRuntime({
      files: [
        {
          dir: builtinDir,
          name: 'review',
          md: makeSkillMd({
            name: 'review',
            displayName: 'Review',
            description: 'review',
            instructions: 'REVIEW_INSTRUCTIONS',
          }),
        },
        {
          dir: userDir,
          name: 'commit',
          md: makeSkillMd({
            name: 'commit',
            displayName: 'Commit',
            description: 'commit',
            instructions: 'COMMIT_INSTRUCTIONS',
          }),
        },
      ],
    });
    await rt.scan();
    expect(rt.isActivated('review')).toBe(false);
    const activated = rt.activate('review');
    expect(activated?.instructions).toBe('REVIEW_INSTRUCTIONS');
    expect(rt.isActivated('review')).toBe(true);
    expect(rt.activate('nonexistent')).toBeNull();
    expect(rt.activatedInstructions().map((s) => s.name)).toEqual(['review']);
    rt.deactivate('review');
    expect(rt.isActivated('review')).toBe(false);
    expect(rt.activatedInstructions()).toEqual([]);
  });

  it('catalogForInjection 仅含 name / displayName / description / whenNotToUse（轻量）', async () => {
    const rt = makeRuntime({
      files: [
        {
          dir: builtinDir,
          name: 'review',
          md: makeSkillMd({
            name: 'review',
            displayName: 'Review',
            description: 'review code',
            whenNotToUse: 'not for refactor',
            instructions: 'LONG_INSTRUCTIONS_SHOULD_NOT_BE_IN_CATALOG',
          }),
        },
      ],
    });
    await rt.scan();
    const cat = rt.catalogForInjection();
    expect(cat).toHaveLength(1);
    expect(cat[0]).toEqual({
      name: 'review',
      displayName: 'Review',
      description: 'review code',
      whenNotToUse: 'not for refactor',
    });
    expect(JSON.stringify(cat[0])).not.toContain('LONG_INSTRUCTIONS');
  });

  it('catalogView 形态：含 origin / source / activated / triggers', async () => {
    const rt = makeRuntime({
      files: [
        {
          dir: builtinDir,
          name: 'review',
          md: makeSkillMd({
            name: 'review',
            displayName: 'Review',
            description: 'review',
            triggers: ['review', 'audit'],
          }),
        },
      ],
    });
    await rt.scan();
    const v = rt.catalogView();
    expect(v).toHaveLength(1);
    const first = v[0] as {
      name: string;
      origin: SkillOrigin;
      displayName: string;
      description: string;
      triggers: readonly string[];
      activated: boolean;
      source: string;
    };
    expect(first.name).toBe('review');
    expect(first.origin).toBe('builtin');
    expect(first.displayName).toBe('Review');
    expect(first.triggers).toEqual(['review', 'audit']);
    expect(first.activated).toBe(false);
    expect(first.source).toContain('SKILL.md');
    rt.activate('review');
    const v2 = rt.catalogView();
    expect(v2[0]?.activated).toBe(true);
  });

  it('buildSkillSlashCommands 把每个 skill 转成 kind="skill" slash 命令', async () => {
    const rt = makeRuntime({
      files: [
        {
          dir: builtinDir,
          name: 'review',
          md: makeSkillMd({ name: 'review', displayName: 'Review', description: 'r' }),
        },
        {
          dir: userDir,
          name: 'commit',
          md: makeSkillMd({ name: 'commit', displayName: 'Commit', description: 'c' }),
        },
      ],
    });
    await rt.scan();
    const cmds = rt.buildSkillSlashCommands();
    expect(cmds).toHaveLength(2);
    expect(cmds.map((c) => c.name).sort()).toEqual(['commit', 'review']);
    expect(cmds.every((c) => c.kind === 'skill')).toBe(true);
    expect(cmds.every((c) => c.skillName === c.name)).toBe(true);
  });
});

describe('SkillsLoaderRuntime · §9.8 trigger 匹配', () => {
  it('matchTrigger jaccard 排序：threshold=0.3 + 含触发词的 query 命中', async () => {
    const rt = makeRuntime({
      files: [
        {
          dir: builtinDir,
          name: 'review',
          md: makeSkillMd({
            name: 'review',
            displayName: 'Review',
            description: 'r',
            triggers: ['review', 'review code', 'audit'],
          }),
        },
        {
          dir: userDir,
          name: 'commit',
          md: makeSkillMd({
            name: 'commit',
            displayName: 'Commit',
            description: 'c',
            triggers: ['git commit'],
          }),
        },
      ],
    });
    await rt.scan();
    const matched = rt.matchTrigger('please review this code now');
    expect(matched.length).toBeGreaterThan(0);
    expect(matched[0]?.name).toBe('review');
    // 完全无关 query → 阈值过滤后无命中
    const none = rt.matchTrigger('今天天气真好');
    expect(none).toEqual([]);
  });
});

describe('SkillsLoaderRuntime · 默认三源目录 helper', () => {
  it('defaultSearchDirs 仅字符串透传', () => {
    const dirs = defaultSearchDirs({
      builtinDir: '/a',
      userDir: '/b',
      projectDir: '/c',
    });
    expect(dirs).toEqual({ builtin: '/a', user: '/b', project: '/c' });
  });
});
