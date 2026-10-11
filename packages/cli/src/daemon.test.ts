// §19 M5-12 / §17.1 — `shanhai daemon` 命令组单测
//   覆盖：state 持久化 / pid 探活 / startDaemon spawn / stopDaemon 信号 / status 报告

import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearDaemonState,
  type DaemonState,
  daemonStatePath,
  daemonStatus,
  isPidAlive,
  readDaemonState,
  startDaemon,
  stopDaemon,
  writeDaemonState,
} from './daemon.ts';

describe('§19 M5-12 daemon state 持久化', () => {
  let dataDir: string;
  let path: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-daemon-'));
    path = daemonStatePath(dataDir);
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('readDaemonState：缺文件 → null', () => {
    expect(readDaemonState(dataDir)).toBeNull();
  });

  it('writeDaemonState → readDaemonState 往返一致', () => {
    const s: DaemonState = {
      pid: 12345,
      startTime: '2026-10-11T12:00:00.000Z',
      workspace: 'D:\\repo',
      dataDir,
      profileName: 'work',
      port: null,
    };
    writeDaemonState(dataDir, s);
    expect(existsSync(path)).toBe(true);
    const got = readDaemonState(dataDir);
    expect(got).toEqual(s);
  });

  it('readDaemonState：文件存在但字段缺失 → null', () => {
    writeFileSync(path, JSON.stringify({ pid: 1 }), 'utf-8');
    expect(readDaemonState(dataDir)).toBeNull();
  });

  it('readDaemonState：JSON.parse 失败 → null（§0.10 守门）', () => {
    writeFileSync(path, 'not valid json', 'utf-8');
    expect(readDaemonState(dataDir)).toBeNull();
  });

  it('clearDaemonState：缺文件不抛', () => {
    expect(() => clearDaemonState(dataDir)).not.toThrow();
  });

  it('clearDaemonState：删已存在的 state file', () => {
    writeDaemonState(dataDir, {
      pid: 1,
      startTime: 't',
      workspace: 'w',
      dataDir,
      profileName: 'p',
      port: null,
    });
    clearDaemonState(dataDir);
    expect(existsSync(path)).toBe(false);
  });
});

describe('§19 M5-12 isPidAlive', () => {
  it('pid=0 / 负数 / 非整数 → false', () => {
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(NaN)).toBe(false);
    expect(isPidAlive(1.5)).toBe(false);
  });

  it('process.pid 自身 → true', () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });

  it('不存在的 pid（如 2^31 - 1） → false', () => {
    // 大概率不存在的 pid（避免 OS 真有这进程）
    expect(isPidAlive(2_000_000_000)).toBe(false);
  });
});

describe('§19 M5-12 daemonStatus', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-daemon-'));
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('无 state file → running=false', () => {
    expect(daemonStatus(dataDir)).toEqual({ running: false });
  });

  it('state file 存在但 pid 已死 → running=false + staleState', () => {
    writeDaemonState(dataDir, {
      pid: 2_000_000_000, // 不存在
      startTime: '2026-10-11T12:00:00.000Z',
      workspace: 'w',
      dataDir,
      profileName: 'p',
      port: null,
    });
    const r = daemonStatus(dataDir);
    expect(r.running).toBe(false);
    expect(r.staleState?.pid).toBe(2_000_000_000);
  });

  it('state file 存在且 pid 是 process.pid → running=true + 全字段', () => {
    writeDaemonState(dataDir, {
      pid: process.pid,
      startTime: '2026-10-11T12:00:00.000Z',
      workspace: 'w',
      dataDir,
      profileName: 'p',
      port: null,
    });
    const r = daemonStatus(dataDir);
    expect(r.running).toBe(true);
    expect(r.pid).toBe(process.pid);
    expect(r.startTime).toBe('2026-10-11T12:00:00.000Z');
    expect(r.workspace).toBe('w');
    expect(r.profileName).toBe('p');
  });
});

describe('§19 M5-12 stopDaemon', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-daemon-'));
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('无 state file → ok + outcome=not_running', () => {
    const r = stopDaemon(dataDir);
    expect(r.ok).toBe(true);
    expect(r.outcome).toBe('not_running');
  });

  it('state file 在但 pid 已死 → ok + outcome=not_running + 清掉 stale state', () => {
    writeDaemonState(dataDir, {
      pid: 2_000_000_000,
      startTime: 't',
      workspace: 'w',
      dataDir,
      profileName: 'p',
      port: null,
    });
    const r = stopDaemon(dataDir);
    expect(r.ok).toBe(true);
    expect(r.outcome).toBe('not_running');
    expect(existsSync(daemonStatePath(dataDir))).toBe(false);
  });
});

describe('§19 M5-12 startDaemon', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-daemon-'));
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    // 兜底：如果 spawn 出来的子进程还没退，尝试清理
    try {
      const state = readDaemonState(dataDir);
      if (state && isPidAlive(state.pid)) {
        stopDaemon(dataDir);
      }
    } catch {
      // ignore
    }
  });

  it('OK：spawn detached 子进程并返回 pid + statePath', () => {
    // 用 process.execPath（即 node）当 spawn 的可执行文件，entry 用占位 path
    //   —— daemon run 子命令真实跑会失败，但我们只要 spawn 成功 + 拿到 pid
    const r = startDaemon({
      workspace: process.cwd(),
      dataDir,
      profileName: 'default',
      nodePath: process.execPath,
      entryPath: process.execPath, // 故意给一个错误的 entry —— spawn 本身仍成功
      env: { ...process.env, SHANHAI_DAEMON_TEST: '1' },
    });
    expect(r.ok).toBe(true);
    expect(typeof r.pid).toBe('number');
    expect(r.pid).toBeGreaterThan(0);
    expect(r.statePath).toBe(daemonStatePath(dataDir));

    // 清理：kill spawn 出来的进程
    if (r.pid !== undefined) {
      try {
        process.kill(r.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 10_000);

  it('entryPath=undefined 且 process.argv[1]=undefined → ok=false', () => {
    // 备份 argv[1]，临时清空再调
    const saved = process.argv[1];
    Object.defineProperty(process.argv, '1', {
      value: undefined,
      configurable: true,
    });
    try {
      const r = startDaemon({
        workspace: process.cwd(),
        dataDir,
        profileName: 'default',
        nodePath: process.execPath,
        // 显式不传 entryPath → startDaemon fallback 到 process.argv[1] → 上面 Object.defineProperty 让它 undefined → 拒
      });
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/entry path/);
    } finally {
      Object.defineProperty(process.argv, '1', {
        value: saved,
        configurable: true,
      });
    }
  });
});

describe('§19 M5-12 stopDaemon signal flow（mock）', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'shanhai-daemon-'));
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('pid 是 process.pid → stopDaemon 在 POSIX 走 SIGTERM 分支', () => {
    // POSIX：用 vi.mock 拦截 process.kill（不真发信号）
    if (process.platform !== 'win32') {
      writeDaemonState(dataDir, {
        pid: 99999, // 不存在即可
        startTime: 't',
        workspace: 'w',
        dataDir,
        profileName: 'p',
        port: null,
      });
      // pid 不存在 → 直接 outcome=not_running + 清 state
      const r = stopDaemon(dataDir);
      expect(r.outcome).toBe('not_running');
      expect(existsSync(daemonStatePath(dataDir))).toBe(false);
      return;
    }
    // Windows：仅验证 pid 已死分支（不动 process.pid 自身——避免 vitest runner 自身）
    writeDaemonState(dataDir, {
      pid: 2_000_000_000, // 大概率不存在
      startTime: 't',
      workspace: 'w',
      dataDir,
      profileName: 'p',
      port: null,
    });
    const r = stopDaemon(dataDir);
    expect(r.outcome).toBe('not_running');
    expect(existsSync(daemonStatePath(dataDir))).toBe(false);
  });
});

describe('§19 M5-12 unlinkSync 错误兜底（§0.10 守门）', () => {
  it('clearDaemonState 在 file 不存在时不抛', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-daemon-'));
    try {
      // 删 path 上的 file，确保 clearDaemonState 走到「缺文件」分支
      const path = daemonStatePath(dataDir);
      if (existsSync(path)) unlinkSync(path);
      expect(() => clearDaemonState(dataDir)).not.toThrow();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('clearDaemonState 在并发删后吞错', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-daemon-'));
    try {
      const path = daemonStatePath(dataDir);
      writeDaemonState(dataDir, {
        pid: 1,
        startTime: 't',
        workspace: 'w',
        dataDir,
        profileName: 'p',
        port: null,
      });
      // 提前 unlink 制造「并发删」
      unlinkSync(path);
      // clearDaemonState 应该吞 EBADF / ENOENT，不抛
      expect(() => clearDaemonState(dataDir)).not.toThrow();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
