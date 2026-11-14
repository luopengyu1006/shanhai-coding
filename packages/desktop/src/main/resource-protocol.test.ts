import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pickBaseRoot, resolveResourcePath, statResource } from './resource-protocol.ts';

const dirs: string[] = [];

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shanhai-res-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('main/resource-protocol', () => {
  it('允许工作区内文件并返回 mime/kind', () => {
    const root = makeRoot();
    const file = join(root, 'out', 'chart.png');
    mkdirSync(join(root, 'out'), { recursive: true });
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const stat = statResource('out/chart.png', [root]);
    expect(stat.exists).toBe(true);
    expect(stat.kind).toBe('image');
    expect(stat.mime).toBe('image/png');
    expect(stat.path.endsWith('chart.png')).toBe(true);
  });

  it('拒绝工作区外路径', () => {
    const root = makeRoot();
    const other = makeRoot();
    const file = join(other, 'secret.txt');
    writeFileSync(file, 'secret');

    const resolved = resolveResourcePath(file, [root]);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('outside_workspace');

    const stat = statResource(file, [root]);
    expect(stat.exists).toBe(false);
    expect(stat.reason).toBe('outside_workspace');
  });

  it('不存在与目录分别给出原因', () => {
    const root = makeRoot();
    mkdirSync(join(root, 'folder'));
    expect(statResource('nope.png', [root]).reason).toBe('nonexistent');
    expect(statResource('folder', [root]).reason).toBe('not_file');
  });

  it('相对路径基准优先使用已登记的 workspaceRoot', () => {
    const a = makeRoot();
    const b = makeRoot();
    writeFileSync(join(b, 'only-b.txt'), 'b');
    const bases = pickBaseRoot(b, [a, b]);
    expect(bases).toBe(b);
    const resolved = resolveResourcePath('only-b.txt', [a, b], bases);
    expect(resolved.ok).toBe(true);
  });

  it('空路径安全返回 nonexistent', () => {
    const root = makeRoot();
    expect(statResource('', [root]).reason).toBe('nonexistent');
  });
});
