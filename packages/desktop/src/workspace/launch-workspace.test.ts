import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildTerminalLaunchSpec, resolveLaunchRoot } from './launch-workspace.ts';

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zh-launch-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace/launch-workspace', () => {
  it('resolveLaunchRoot：已登记且存在的目录通过', () => {
    const root = makeDir();
    expect(resolveLaunchRoot(root, [root])).toBe(resolve(root));
  });

  it('resolveLaunchRoot：未登记路径被拒绝', () => {
    const registered = makeDir();
    const other = makeDir();
    expect(() => resolveLaunchRoot(other, [registered])).toThrow('只能打开已登记的项目目录');
  });

  it('resolveLaunchRoot：空路径 / 不存在的目录被拒绝', () => {
    const root = makeDir();
    expect(() => resolveLaunchRoot('', [root])).toThrow('工作目录为空');
    expect(() => resolveLaunchRoot(join(root, 'missing'), [root])).toThrow('工作目录不存在');
  });

  it('resolveLaunchRoot：文件路径被拒绝（必须是目录）', () => {
    const root = makeDir();
    const file = join(root, 'note.txt');
    writeFileSync(file, 'x', 'utf-8');
    expect(() => resolveLaunchRoot(file, [root])).toThrow('工作目录不存在');
  });

  it('buildTerminalLaunchSpec：Windows 经 start 新开控制台，目录作为 cwd', () => {
    expect(buildTerminalLaunchSpec('D:\\proj\\demo', 'win32')).toEqual({
      command: 'cmd.exe',
      args: ['/c', 'start', '', 'cmd.exe', '/k'],
      cwd: 'D:\\proj\\demo',
    });
  });

  it('buildTerminalLaunchSpec：macOS / Linux 走各自默认终端', () => {
    expect(buildTerminalLaunchSpec('/proj/demo', 'darwin')).toEqual({
      command: 'open',
      args: ['-a', 'Terminal', '/proj/demo'],
      cwd: '/proj/demo',
    });
    expect(buildTerminalLaunchSpec('/proj/demo', 'linux')).toEqual({
      command: 'x-terminal-emulator',
      args: [],
      cwd: '/proj/demo',
    });
  });
});
