// §remote-settings — remote.json / SecretStore 读写单测
//   覆盖：保存后 load 生效、app_secret 不落 json、fail-closed 原因、清空 secret。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hasRemoteAppSecret,
  loadRemoteSettings,
  REMOTE_DEFAULTS,
  REMOTE_SETTINGS_FILE,
  readRemoteSettingsFile,
  type SaveRemoteSettingsInput,
  saveRemoteSettingsFile,
} from './settings.ts';

function baseInput(overrides: Partial<SaveRemoteSettingsInput> = {}): SaveRemoteSettingsInput {
  return {
    enabled: true,
    appId: 'cli_test',
    appSecret: 'secret-value',
    allowedOpenIds: ['ou_1'],
    projects: [{ alias: 'demo', label: 'Demo', workspaceRoot: 'D:/demo' }],
    defaultProject: 'demo',
    askUserTimeoutMs: REMOTE_DEFAULTS.askUserTimeoutMs,
    permissionTimeoutMs: REMOTE_DEFAULTS.permissionTimeoutMs,
    progressUpdateMs: REMOTE_DEFAULTS.progressUpdateMs,
    allowSessionScope: true,
    groupMode: 'topic',
    ...overrides,
  };
}

describe('remote settings', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-remote-settings-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('保存后 loadRemoteSettings 返回完整配置（含解密后的 secret）', async () => {
    await saveRemoteSettingsFile(dir, baseInput());
    const loaded = await loadRemoteSettings(dir);
    expect(loaded.settings).not.toBeNull();
    expect(loaded.settings?.appId).toBe('cli_test');
    expect(loaded.settings?.appSecret).toBe('secret-value');
    expect(loaded.settings?.allowedOpenIds).toEqual(['ou_1']);
    expect(loaded.settings?.projects).toHaveLength(1);
    expect(loaded.settings?.defaultProject).toBe('demo');
  });

  it('remote.json 不含明文 app_secret', async () => {
    await saveRemoteSettingsFile(dir, baseInput());
    const raw = readFileSync(join(dir, REMOTE_SETTINGS_FILE), 'utf-8');
    expect(raw).not.toContain('secret-value');
    expect(raw).toContain('feishu.appSecret');
  });

  it('appSecret 省略时保留原 secret；null 时清除', async () => {
    await saveRemoteSettingsFile(dir, baseInput());
    const { appSecret: _omit, ...withoutSecret } = baseInput({ appId: 'cli_next' });
    await saveRemoteSettingsFile(dir, withoutSecret);
    expect(await hasRemoteAppSecret(dir)).toBe(true);
    expect((await loadRemoteSettings(dir)).settings?.appSecret).toBe('secret-value');

    await saveRemoteSettingsFile(dir, baseInput({ appSecret: null }));
    expect(await hasRemoteAppSecret(dir)).toBe(false);
    const loaded = await loadRemoteSettings(dir);
    expect(loaded.settings).toBeNull();
    expect(loaded.reason).toContain('app_secret');
  });

  it('白名单为空 → fail-closed（reason 明确）', async () => {
    await saveRemoteSettingsFile(dir, baseInput({ allowedOpenIds: [] }));
    const loaded = await loadRemoteSettings(dir);
    expect(loaded.settings).toBeNull();
    expect(loaded.reason).toContain('allowedOpenIds');
  });

  it('enabled=false → 不启动远程', async () => {
    await saveRemoteSettingsFile(dir, baseInput({ enabled: false }));
    const loaded = await loadRemoteSettings(dir);
    expect(loaded.settings).toBeNull();
    expect(loaded.reason).toContain('enabled');
  });

  it('readRemoteSettingsFile 容忍损坏 JSON', async () => {
    writeFileSync(join(dir, REMOTE_SETTINGS_FILE), '{ not json', 'utf-8');
    const raw = readRemoteSettingsFile(dir);
    expect(raw.exists).toBe(true);
    expect(raw.file).toEqual({});
  });

  it('会话同步群 / 流式开关 / 宽范围审批可持久化', async () => {
    await saveRemoteSettingsFile(
      dir,
      baseInput({
        sessionSyncChatId: ' oc_sync ',
        streamMode: 'off',
        allowBroadScope: true,
      }),
    );
    const loaded = await loadRemoteSettings(dir);
    expect(loaded.settings?.sessionSyncChatId).toBe('oc_sync');
    expect(loaded.settings?.streamMode).toBe('off');
    expect(loaded.settings?.allowBroadScope).toBe(true);
  });
});
