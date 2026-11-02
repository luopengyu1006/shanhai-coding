import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachPermissionSettingsIpc,
  readPermissionMode,
  writePermissionMode,
} from './permission-settings-handler.ts';

describe('审批模式设置', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-perm-settings-'));
    delete process.env['SHANHAI_PERMISSION_MODE'];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['SHANHAI_PERMISSION_MODE'];
  });

  it('缺省 balanced；文件 > env', () => {
    expect(readPermissionMode(dir)).toBe('balanced');
    process.env['SHANHAI_PERMISSION_MODE'] = 'strict';
    expect(readPermissionMode(dir)).toBe('strict');
    writePermissionMode(dir, 'open');
    expect(readPermissionMode(dir)).toBe('open');
  });

  it('损坏文件回落 env / 默认', () => {
    writeFileSync(join(dir, 'permission-settings.json'), 'not-json', 'utf8');
    expect(readPermissionMode(dir)).toBe('balanced');
  });

  it('setMode 校验取值、持久化并回调', () => {
    let current: 'strict' | 'balanced' | 'open' = 'balanced';
    const onChange = vi.fn((mode: 'strict' | 'balanced' | 'open') => {
      current = mode;
    });
    const h = attachPermissionSettingsIpc({
      dataDir: dir,
      getMode: () => current,
      onModeChange: onChange,
    });
    expect(h.getMode()).toEqual({ mode: 'balanced' });
    expect(h.setMode('open')).toEqual({ mode: 'open' });
    expect(onChange).toHaveBeenCalledWith('open');
    expect(readPermissionMode(dir)).toBe('open');
    expect(h.setMode('nope')).toEqual({ error: 'permission.mode.set: invalid mode' });
  });
});
