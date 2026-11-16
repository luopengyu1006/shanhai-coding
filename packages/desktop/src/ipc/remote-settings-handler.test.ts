// §remote-settings — remote-settings-handler 单测
//   覆盖：空配置回显 / 校验（启用必填 + 白名单 fail-closed + 目录存在）/ 保存后回显 /
//   默认项目回落 / status 映射。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteSettingsSaveParams } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachRemoteSettingsIpc, type RemoteStatusSnapshot } from './remote-settings-handler.ts';

describe('remote-settings-handler', () => {
  let dir: string;
  let restarted: number;
  let snapshot: RemoteStatusSnapshot | null;

  const handler = (): ReturnType<typeof attachRemoteSettingsIpc> =>
    attachRemoteSettingsIpc({
      dataDir: dir,
      status: () => snapshot,
      restart: async () => {
        restarted += 1;
        return { ok: true, error: null };
      },
    });

  function params(overrides: Partial<RemoteSettingsSaveParams> = {}): RemoteSettingsSaveParams {
    return {
      enabled: true,
      appId: 'cli_test',
      appSecret: 'secret-value',
      allowedOpenIds: ['ou_1', ' ou_1 ', 'ou_2'],
      projects: [{ alias: 'demo', label: 'Demo', workspaceRoot: dir }],
      defaultProject: 'demo',
      askUserTimeoutMs: 24 * 60 * 60 * 1000,
      permissionTimeoutMs: 30 * 60 * 1000,
      progressUpdateMs: 5_000,
      allowSessionScope: true,
      groupMode: 'topic',
      sessionSyncChatId: '',
      streamMode: 'summary',
      allowBroadScope: false,
      deliverMedia: true,
      ...overrides,
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-remote-handler-'));
    restarted = 0;
    snapshot = null;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('空配置：返回默认值 + issue', async () => {
    const view = await handler().get();
    expect(view.exists).toBe(false);
    expect(view.enabled).toBe(false);
    expect(view.hasAppSecret).toBe(false);
    expect(view.askUserTimeoutMs).toBe(24 * 60 * 60 * 1000);
    expect(view.issue).toContain('remote.json');
  });

  it('启用但未填 app_secret → 拒绝保存', async () => {
    const { appSecret: _omit, ...withoutSecret } = params();
    await expect(handler().set(withoutSecret)).rejects.toThrow(/App Secret/);
    expect(restarted).toBe(0);
  });

  it('启用但白名单为空 → 拒绝（fail-closed）', async () => {
    await expect(handler().set(params({ allowedOpenIds: ['  '] }))).rejects.toThrow(/白名单/);
  });

  it('启用但项目目录不存在 → 拒绝', async () => {
    await expect(
      handler().set(
        params({ projects: [{ alias: 'x', label: 'X', workspaceRoot: join(dir, 'missing') }] }),
      ),
    ).rejects.toThrow(/不存在/);
  });

  it('别名重复 → 拒绝', async () => {
    await expect(
      handler().set(
        params({
          projects: [
            { alias: 'same', label: 'A', workspaceRoot: dir },
            { alias: 'same', label: 'B', workspaceRoot: dir },
          ],
        }),
      ),
    ).rejects.toThrow(/别名重复/);
  });

  it('保存成功：脱敏回显 + 白名单去重 + 触发 restart', async () => {
    const out = await handler().set(params());
    expect(restarted).toBe(1);
    expect(out.settings.enabled).toBe(true);
    expect(out.settings.appId).toBe('cli_test');
    expect(out.settings.hasAppSecret).toBe(true);
    expect(out.settings.allowedOpenIds).toEqual(['ou_1', 'ou_2']);
    expect(JSON.stringify(out.settings)).not.toContain('secret-value');
    expect(out.restarted).toBe(true);
  });

  it('defaultProject 不在项目列表 → 回落到第一个项目', async () => {
    const out = await handler().set(params({ defaultProject: 'ghost' }));
    expect(out.settings.defaultProject).toBe('demo');
  });

  it('关闭启用时允许白名单为空（仅保存配置）', async () => {
    const out = await handler().set(params({ enabled: false, allowedOpenIds: [] }));
    expect(out.settings.enabled).toBe(false);
    expect(out.settings.allowedOpenIds).toEqual([]);
  });

  it('超时被夹到安全区间', async () => {
    const out = await handler().set(params({ askUserTimeoutMs: 1, progressUpdateMs: 999_999 }));
    expect(out.settings.askUserTimeoutMs).toBe(5 * 60 * 1000);
    expect(out.settings.progressUpdateMs).toBe(60_000);
  });

  it('status：桥未装配 → attached=false；装配后透传快照', async () => {
    expect(handler().status().attached).toBe(false);
    snapshot = {
      running: true,
      connected: true,
      lastError: null,
      allowedUsers: 2,
      projects: 1,
      boundSessions: 3,
      pending: 1,
    };
    const s = handler().status();
    expect(s.attached).toBe(true);
    expect(s.connected).toBe(true);
    expect(s.pending).toBe(1);
  });
});
