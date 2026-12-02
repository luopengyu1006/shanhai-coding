import { describe, expect, it } from 'vitest';
import {
  groupSessionsByProject,
  type ProjectMeta,
  projectNameFromRoot,
  type SidebarSession,
} from './session-grouping.ts';

describe('session-grouping', () => {
  // ─── projectNameFromRoot ───────────────────────────────────────────

  describe('projectNameFromRoot', () => {
    it('Unix 路径取 basename', () => {
      expect(projectNameFromRoot('/home/user/my-project')).toBe('my-project');
    });

    it('Windows 反斜杠路径取 basename', () => {
      expect(projectNameFromRoot('d:\\work\\alpha')).toBe('alpha');
    });

    it('Windows 正斜杠路径取 basename', () => {
      expect(projectNameFromRoot('d:/work/beta')).toBe('beta');
    });

    it('根路径返回原值', () => {
      expect(projectNameFromRoot('/')).toBe('/');
    });
  });

  // ─── groupSessionsByProject ───────────────────────────────────────

  describe('groupSessionsByProject', () => {
    const projects: ProjectMeta[] = [
      {
        root: 'd:/work/alpha',
        name: 'alpha',
        lastOpenedAt: '2026-10-13T10:00:00.000Z',
        active: false,
        missing: false,
      },
      {
        root: 'd:/work/beta',
        name: 'beta',
        lastOpenedAt: '2026-10-14T10:00:00.000Z',
        active: false,
        missing: false,
      },
      {
        root: 'd:/work/gamma',
        name: 'gamma',
        lastOpenedAt: '2026-10-12T10:00:00.000Z',
        active: false,
        missing: true,
      },
    ];

    it('无项目元数据时返回 null（降级扁平列表）', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
      ];
      expect(groupSessionsByProject(sessions, undefined)).toBeNull();
      expect(groupSessionsByProject(sessions, [])).toBeNull();
    });

    it('按 workspaceRoot 分组会话', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
        {
          id: 'b',
          title: 'B',
          updatedAt: '2026-10-14T10:00:00.000Z',
          workspaceRoot: 'd:/work/beta',
        },
        {
          id: 'c',
          title: 'C',
          updatedAt: '2026-10-15T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
      ];
      const result = groupSessionsByProject(sessions, projects);
      expect(result).not.toBeNull();
      expect(result!.groups).toHaveLength(3); // alpha + beta + gamma(空项目)
      const alpha = result!.groups.find((g) => g.root === 'd:/work/alpha');
      expect(alpha?.sessions).toHaveLength(2);
      expect(alpha?.name).toBe('alpha');
      expect(alpha?.sessionCount).toBe(2);
    });

    it('有运行中会话的项目排第一', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
        {
          id: 'b',
          title: 'B',
          updatedAt: '2026-10-14T10:00:00.000Z',
          workspaceRoot: 'd:/work/beta',
        },
      ];
      const result = groupSessionsByProject(sessions, projects, ['a']);
      expect(result).not.toBeNull();
      expect(result!.groups[0]?.root).toBe('d:/work/alpha');
    });

    it('无激活项目时按 lastOpenedAt 倒序排列', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
        {
          id: 'b',
          title: 'B',
          updatedAt: '2026-10-14T10:00:00.000Z',
          workspaceRoot: 'd:/work/beta',
        },
      ];
      const result = groupSessionsByProject(sessions, projects);
      expect(result).not.toBeNull();
      // beta lastOpenedAt > alpha lastOpenedAt > gamma lastOpenedAt
      expect(result!.groups[0]?.root).toBe('d:/work/beta');
      expect(result!.groups[1]?.root).toBe('d:/work/alpha');
      // gamma 是空项目，排在最后
      expect(result!.groups[2]?.root).toBe('d:/work/gamma');
    });

    it('组内会话按 updatedAt 倒序排列', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
        {
          id: 'c',
          title: 'C',
          updatedAt: '2026-10-15T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
        {
          id: 'b',
          title: 'B',
          updatedAt: '2026-10-14T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
      ];
      const result = groupSessionsByProject(sessions, projects);
      expect(result).not.toBeNull();
      const alpha = result!.groups.find((g) => g.root === 'd:/work/alpha');
      expect(alpha?.sessions.map((s) => s.id)).toEqual(['c', 'b', 'a']);
    });

    it('无 workspaceRoot 的会话归入未分组', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
        { id: 'x', title: 'X', updatedAt: '2026-10-14T10:00:00.000Z' }, // 无 workspaceRoot
        { id: 'y', title: 'Y', updatedAt: '2026-10-15T10:00:00.000Z' }, // 无 workspaceRoot
      ];
      const result = groupSessionsByProject(sessions, projects);
      expect(result).not.toBeNull();
      expect(result!.ungrouped.sessions).toHaveLength(2);
      expect(result!.ungrouped.sessionCount).toBe(2);
      expect(result!.ungrouped.root).toBe('__ungrouped__');
    });

    it('missing 项目标记正确', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/gamma',
        },
      ];
      const result = groupSessionsByProject(sessions, projects);
      expect(result).not.toBeNull();
      const gamma = result!.groups.find((g) => g.root === 'd:/work/gamma');
      expect(gamma?.missing).toBe(true);
    });

    it('空项目（注册了但无会话）也出现在分组中', () => {
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/alpha',
        },
      ];
      const result = groupSessionsByProject(sessions, projects);
      expect(result).not.toBeNull();
      // alpha 有会话，beta 和 gamma 无会话
      const beta = result!.groups.find((g) => g.root === 'd:/work/beta');
      expect(beta?.sessions).toHaveLength(0);
      expect(beta?.sessionCount).toBe(0);
    });

    it('sessions 有 workspaceRoot 但 projects 未登记时，从路径提取 name', () => {
      const unregisteredProjects: ProjectMeta[] = [
        {
          root: 'd:/work/alpha',
          name: 'alpha',
          lastOpenedAt: '2026-10-13T10:00:00.000Z',
          active: false,
          missing: false,
        },
      ];
      const sessions: SidebarSession[] = [
        {
          id: 'a',
          title: 'A',
          updatedAt: '2026-10-13T10:00:00.000Z',
          workspaceRoot: 'd:/work/unregistered',
        },
      ];
      const result = groupSessionsByProject(sessions, unregisteredProjects);
      expect(result).not.toBeNull();
      const unreg = result!.groups.find((g) => g.root === 'd:/work/unregistered');
      expect(unreg?.name).toBe('unregistered');
      expect(unreg?.missing).toBe(false);
    });

    it('全部会话无 workspaceRoot 时只有未分组', () => {
      const sessions: SidebarSession[] = [
        { id: 'a', title: 'A', updatedAt: '2026-10-13T10:00:00.000Z' },
        { id: 'b', title: 'B', updatedAt: '2026-10-14T10:00:00.000Z' },
      ];
      const result = groupSessionsByProject(sessions, projects);
      expect(result).not.toBeNull();
      expect(result!.groups).toHaveLength(3); // 三个空项目
      expect(result!.ungrouped.sessions).toHaveLength(2);
    });

    it('空 sessions + 有 projects → 全空项目', () => {
      const result = groupSessionsByProject([], projects);
      expect(result).not.toBeNull();
      expect(result!.groups).toHaveLength(3);
      expect(result!.groups.every((g) => g.sessions.length === 0)).toBe(true);
      expect(result!.ungrouped.sessionCount).toBe(0);
    });
  });
});
