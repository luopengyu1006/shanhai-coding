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

  // ─── ADR-0088 修 bug：模型把工作区目录名又写进 path ──────────────────────
  it('path 首段等于工作区目录名时回溯父目录并命中真实文件', () => {
    const parent = makeRoot();
    const base = join(parent, 'ws');
    mkdirSync(base, { recursive: true });
    const file = join(base, 'poem.md');
    writeFileSync(file, 'poem');

    // path 冗余了工作区目录名：ws/poem.md
    const resolved = resolveResourcePath('ws/poem.md', [parent], base);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.file.endsWith(join('ws', 'poem.md'))).toBe(true);
      expect(resolved.bytes).toBe(4);
    }
  });

  it('path 首段不等于工作区目录名时不回溯（行为不变）', () => {
    const parent = makeRoot();
    const base = join(parent, 'ws');
    mkdirSync(base, { recursive: true });
    // 陷阱：同名目录在父层级存在，但首段不匹配 → 不得回溯命中
    mkdirSync(join(parent, 'out'), { recursive: true });
    writeFileSync(join(parent, 'out', 'x.txt'), 'trap');

    const resolved = resolveResourcePath('out/x.txt', [parent], base);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('nonexistent');
  });

  it('回溯命中若越出所有已登记根仍判 outside_workspace', () => {
    const outside = makeRoot();
    const base = join(outside, 'ws');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'x.txt'), 'x');
    const registered = makeRoot();

    const resolved = resolveResourcePath('ws/x.txt', [registered], base);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('outside_workspace');
  });

  it('绝对路径不受回溯影响', () => {
    const root = makeRoot();
    const file = join(root, 'a.txt');
    writeFileSync(file, 'a');
    const resolved = resolveResourcePath(file, [root], join(root, 'ws'));
    expect(resolved.ok).toBe(true);
  });
});
