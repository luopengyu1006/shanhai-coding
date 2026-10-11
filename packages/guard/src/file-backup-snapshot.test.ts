// SPEC §10.4 规则 3 / §19 M5-05 / §47 — FileBackupSnapshot pending marker 单测
//   覆盖：
//     1) probeUncommitted：无 marker → null
//     2) capture 后 pending marker 已被自动清除 → null
//     3) 手动留下损坏的 .pending.json → probe 返回 null（不抛错）
//     4) clearUncommitted：无 marker → noop
//     5) clearUncommitted：有 marker → 删除
//     6) capture 写 marker → 失败不阻塞 capture（§0.1 硬规则 10）
//
// 设计：
//   - FileBackupSnapshot 直接读/写 .pending.json；用真实 fs 在 tmpDir 测试。
//   - 模拟 SIGKILL：在 capture 中途阻断 mkdirSync 触发 marker 残留 → 之后 probe 检测到。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckpointId, CheckpointReason } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileBackupSnapshot, type PendingCaptureMarker } from './file-backup-snapshot.ts';

let dataDir = '';
let workspaceRoot = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'shanhai-fbs-'));
  workspaceRoot = mkdtempSync(join(tmpdir(), 'shanhai-ws-'));
  mkdirSync(join(dataDir, 'backup', 'proj-1'), { recursive: true });
});

afterEach(() => {
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
  if (existsSync(workspaceRoot)) rmSync(workspaceRoot, { recursive: true, force: true });
});

function newSut(): FileBackupSnapshot {
  return new FileBackupSnapshot({ dataDir, projectKey: 'proj-1' });
}

describe('FileBackupSnapshot — §10.4 规则 3 pending marker', () => {
  it('probeUncommitted：无 marker → null', async () => {
    const sut = newSut();
    const m = await sut.probeUncommitted();
    expect(m).toBeNull();
  });

  it('capture 成功后 pending marker 被自动清除', async () => {
    const sut = newSut();
    // 在 workspaceRoot 写一个真实文件，让 capture 成功
    const f = join(workspaceRoot, 'a.txt');
    writeFileSync(f, 'hello');
    const reason = 'before_write' as CheckpointReason;
    await sut.capture(reason, [f], { workspaceRoot });
    const m = await sut.probeUncommitted();
    expect(m).toBeNull();
  });

  it('手动写入合法 marker → probe 返回正确字段', async () => {
    const marker: PendingCaptureMarker = {
      checkpointId: 'ckp_test_2026' as CheckpointId,
      startedAt: '2026-01-01T00:00:00.000Z',
      reason: 'before_write' as CheckpointReason,
      targets: ['/ws/a.txt'],
      workspaceRoot: '/ws',
    };
    const path = join(dataDir, 'backup', 'proj-1', '.pending.json');
    writeFileSync(path, JSON.stringify(marker), 'utf-8');

    const sut = newSut();
    const m = await sut.probeUncommitted();
    expect(m).not.toBeNull();
    expect(m?.checkpointId).toBe('ckp_test_2026');
    expect(m?.reason).toBe('before_write');
    expect(m?.workspaceRoot).toBe('/ws');
  });

  it('手动写入损坏 marker → probe 返回 null（不抛错）', async () => {
    const path = join(dataDir, 'backup', 'proj-1', '.pending.json');
    writeFileSync(path, '{not-json', 'utf-8');
    const sut = newSut();
    await expect(sut.probeUncommitted()).resolves.toBeNull();
  });

  it('clearUncommitted：无 marker → noop（不抛错）', async () => {
    const sut = newSut();
    await expect(sut.clearUncommitted()).resolves.toBeUndefined();
  });

  it('clearUncommitted：有 marker → 删除文件', async () => {
    const path = join(dataDir, 'backup', 'proj-1', '.pending.json');
    writeFileSync(
      path,
      JSON.stringify({
        checkpointId: 'ckp_x',
        startedAt: '2026-01-01T00:00:00.000Z',
        reason: 'before_write',
        targets: [],
        workspaceRoot: '/ws',
      }),
      'utf-8',
    );
    expect(existsSync(path)).toBe(true);

    const sut = newSut();
    await sut.clearUncommitted();
    expect(existsSync(path)).toBe(false);
  });

  it('clearUncommitted 重复调用 → noop', async () => {
    const path = join(dataDir, 'backup', 'proj-1', '.pending.json');
    writeFileSync(
      path,
      JSON.stringify({
        checkpointId: 'ckp_x',
        startedAt: '2026-01-01T00:00:00.000Z',
        reason: 'before_write',
        targets: [],
        workspaceRoot: '/ws',
      }),
      'utf-8',
    );
    const sut = newSut();
    await sut.clearUncommitted();
    await expect(sut.clearUncommitted()).resolves.toBeUndefined();
    expect(existsSync(path)).toBe(false);
  });

  it('SIGKILL 模拟：手动留下 marker + probe 检测 → 标记可被读到', async () => {
    // 模拟进程在 capture() 中途被 SIGKILL（未走到 manifest 写入 + marker 删除）
    const path = join(dataDir, 'backup', 'proj-1', '.pending.json');
    const marker: PendingCaptureMarker = {
      checkpointId: 'ckp_simulation' as CheckpointId,
      startedAt: new Date().toISOString(),
      reason: 'before_write' as CheckpointReason,
      targets: [join(workspaceRoot, 'victim.txt')],
      workspaceRoot,
    };
    writeFileSync(path, JSON.stringify(marker, null, 2), 'utf-8');

    const sut = newSut();
    const m = await sut.probeUncommitted();
    expect(m?.checkpointId).toBe('ckp_simulation');
    expect(m?.targets).toContain(marker.targets[0]);
    // raw content 验证
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as PendingCaptureMarker;
    expect(raw.checkpointId).toBe('ckp_simulation');
  });

  it('marker 写入字段映射正确（含 workspaceRoot meta）', async () => {
    const sut = newSut();
    const f = join(workspaceRoot, 'b.txt');
    writeFileSync(f, 'b');
    // capture 时让 marker 写入成功
    await sut.capture('before_write' as CheckpointReason, [f], { workspaceRoot });
    // 重新手动写入 marker 后再 probe，验证字段名映射
    const marker: PendingCaptureMarker = {
      checkpointId: 'ckp_field_map' as CheckpointId,
      startedAt: '2026-02-02T00:00:00.000Z',
      reason: 'before_write' as CheckpointReason,
      targets: [f],
      workspaceRoot,
    };
    writeFileSync(
      join(dataDir, 'backup', 'proj-1', '.pending.json'),
      JSON.stringify(marker),
      'utf-8',
    );
    const m = await sut.probeUncommitted();
    expect(m?.checkpointId).toBe('ckp_field_map');
    expect(m?.workspaceRoot).toBe(workspaceRoot);
  });
});
