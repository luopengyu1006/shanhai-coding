import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceBindingError } from '@shanhai/guard';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceService } from './workspace-service.ts';

describe('WorkspaceService', () => {
  let dir: string;
  let dataDir: string;
  let alpha: string;
  let beta: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-wsvc-'));
    dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    alpha = join(dir, 'alpha');
    beta = join(dir, 'beta');
    mkdirSync(alpha);
    mkdirSync(beta);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('首次启动把 fallback 目录登记为激活项目', () => {
    const svc = new WorkspaceService({ dataDir, fallbackRoot: alpha });
    const state = svc.list();
    expect(state.activeRoot?.toLowerCase()).toBe(alpha.replace(/\\/g, '/').toLowerCase());
    expect(state.projects).toHaveLength(1);
    expect(state.projects[0]?.active).toBe(true);
    expect(state.projects[0]?.missing).toBe(false);
  });

  it('open 切换项目并去重（同一目录只登记一次）', () => {
    const svc = new WorkspaceService({ dataDir, fallbackRoot: alpha });
    const state = svc.open(beta);
    expect(state.activeRoot?.toLowerCase()).toBe(beta.replace(/\\/g, '/').toLowerCase());
    expect(state.projects).toHaveLength(2);

    const again = svc.open(beta);
    expect(again.projects).toHaveLength(2);
    expect(again.projects.filter((p) => p.active)).toHaveLength(1);
  });

  it('open 拒绝不存在的目录 / 磁盘根', () => {
    const svc = new WorkspaceService({ dataDir, fallbackRoot: alpha });
    expect(() => svc.open(join(dir, 'missing'))).toThrow(WorkspaceBindingError);
    const root = process.platform === 'win32' ? 'C:\\' : '/';
    expect(() => svc.open(root)).toThrow(WorkspaceBindingError);
  });

  it('remove 当前项目后退到最近打开的下一个', () => {
    const svc = new WorkspaceService({ dataDir, fallbackRoot: alpha });
    svc.open(beta);
    const state = svc.remove(beta);
    expect(state.activeRoot?.toLowerCase()).toBe(alpha.replace(/\\/g, '/').toLowerCase());
    expect(state.projects).toHaveLength(1);
  });

  it('状态落盘并可重新读回', () => {
    const svc = new WorkspaceService({ dataDir, fallbackRoot: alpha });
    svc.open(beta);
    const file = join(dataDir, 'workspaces.json');
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as { activeRoot: string };
    expect(raw.activeRoot.toLowerCase()).toBe(beta.replace(/\\/g, '/').toLowerCase());

    const reloaded = new WorkspaceService({ dataDir, fallbackRoot: alpha });
    expect(reloaded.list().activeRoot?.toLowerCase()).toBe(beta.replace(/\\/g, '/').toLowerCase());
  });

  it('目录被删除后 list 标记 missing', () => {
    const svc = new WorkspaceService({ dataDir, fallbackRoot: alpha });
    svc.open(beta);
    rmSync(beta, { recursive: true, force: true });
    const view = svc
      .list()
      .projects.find((p) => p.root.toLowerCase() === beta.replace(/\\/g, '/').toLowerCase());
    expect(view?.missing).toBe(true);
  });
});
