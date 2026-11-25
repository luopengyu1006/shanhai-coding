// 随包二进制定位（CLI 侧）—— 与桌面端 main.ts 的 ensureBundledRipgrepEnv /
// ensureBundledGitEnv 同型。
//
// 覆盖：
//   1) rg：<dir>/rg.exe 与 <dir>/rg/rg.exe 两种布局都能找到
//   2) git：<dir>/git/git.exe 与 <dir>/git/cmd/git.exe（MinGit 布局）都能找到
//   3) 用户已设置 SHANHAI_RG_PATH / SHANHAI_GIT_PATH → 不覆盖
//   4) 系统已有 git → 不启用随包版本（用用户自己那份）
//   5) 找不到 → 返回 null（不抛）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { locateGit } from '@shanhai/guard';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bundledToolPaths, ensureBundledGitEnv, ensureBundledRipgrepEnv } from './bundled-tools.ts';

const RG_EXE = process.platform === 'win32' ? 'rg.exe' : 'rg';
const GIT_EXE = process.platform === 'win32' ? 'git.exe' : 'git';

function touch(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '', 'utf-8');
}

/** 本机是否已有可用 git（决定随包 git 是否启用）。 */
function systemHasGit(): boolean {
  try {
    return locateGit().ok;
  } catch {
    return false;
  }
}

/**
 * 造一个「假模块位置」：metaUrl 指向 <tmp>/cli/main.mjs，
 * 随包资源在 <tmp>/bin/（对应安装布局 <resources>/cli → <resources>/bin）。
 */
function makeLayout(): { moduleUrl: string; binDir: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'shanhai-bundled-'));
  const cliDir = join(root, 'cli');
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(join(cliDir, 'main.mjs'), '', 'utf-8');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  return { moduleUrl: pathToFileURL(join(cliDir, 'main.mjs')).href, binDir, root };
}

describe('bundled-tools · 随包二进制定位', () => {
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = {
      SHANHAI_RG_PATH: process.env['SHANHAI_RG_PATH'],
      SHANHAI_GIT_PATH: process.env['SHANHAI_GIT_PATH'],
    };
    delete process.env['SHANHAI_RG_PATH'];
    delete process.env['SHANHAI_GIT_PATH'];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('rg：bin/rg.exe（单文件布局）', () => {
    const layout = makeLayout();
    try {
      const exe = join(layout.binDir, RG_EXE);
      touch(exe);
      const found = ensureBundledRipgrepEnv(layout.moduleUrl);
      expect(found).toBe(exe);
      expect(process.env['SHANHAI_RG_PATH']).toBe(exe);
    } finally {
      rmSync(layout.root, { recursive: true, force: true });
    }
  });

  it('rg：bin/rg/rg.exe（目录布局）', () => {
    const layout = makeLayout();
    try {
      const exe = join(layout.binDir, 'rg', RG_EXE);
      touch(exe);
      const found = ensureBundledRipgrepEnv(layout.moduleUrl);
      expect(found).toBe(exe);
    } finally {
      rmSync(layout.root, { recursive: true, force: true });
    }
  });

  it('git：bin/git/cmd/git.exe（MinGit 布局）—— 系统无 git 时才启用随包版本', () => {
    const layout = makeLayout();
    const savedPath = process.env['PATH'];
    try {
      const exe = join(layout.binDir, 'git', 'cmd', GIT_EXE);
      touch(exe);
      // 系统已有 git 时**故意不启用**随包版本（与桌面端同）：
      //   已装 git 的用户继续用自己那份（版本/凭据/配置都熟悉），行为不变。
      const found = ensureBundledGitEnv(layout.moduleUrl);
      if (systemHasGit()) {
        expect(found).toBeNull();
        expect(process.env['SHANHAI_GIT_PATH']).toBeUndefined();
      } else {
        expect(found).toBe(exe);
        expect(process.env['SHANHAI_GIT_PATH']).toBe(exe);
      }
    } finally {
      if (savedPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = savedPath;
      rmSync(layout.root, { recursive: true, force: true });
    }
  });

  it('用户已设置 SHANHAI_RG_PATH → 不覆盖', () => {
    const layout = makeLayout();
    try {
      touch(join(layout.binDir, RG_EXE));
      process.env['SHANHAI_RG_PATH'] = 'D:/custom/rg.exe';
      const found = ensureBundledRipgrepEnv(layout.moduleUrl);
      expect(found).toBe('D:/custom/rg.exe');
      expect(process.env['SHANHAI_RG_PATH']).toBe('D:/custom/rg.exe');
    } finally {
      rmSync(layout.root, { recursive: true, force: true });
    }
  });

  it('找不到任何二进制 → 返回 null（不抛）', () => {
    const layout = makeLayout();
    try {
      expect(ensureBundledRipgrepEnv(layout.moduleUrl)).toBeNull();
      expect(bundledToolPaths(layout.moduleUrl).rg).toBeNull();
    } finally {
      rmSync(layout.root, { recursive: true, force: true });
    }
  });
});
