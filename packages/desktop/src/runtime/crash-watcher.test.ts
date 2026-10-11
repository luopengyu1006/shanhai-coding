// SPEC §2.4 规则 2 / §19 M5-06 — CrashWatcher 单测（3 次上限 + 自动重启）
//   覆盖：
//     1) trigger() 后 capture 落盘 + onEvent('recovered')
//     2) 连续 3 次崩溃 → 第 3 次 onEvent('stop') + 不再 emit recovered
//     3) crash count 持久化在 <dataDir>/runtime.crash-count（重启后保留）
//     4) markColdStartSucceeded() → 清零 count
//     5) onBeforeRestart 返回 'stop' → 立即 stop，不再恢复
//     6) onBeforeRestart 抛错 → 视为 stop
//     7) stopped 后再触发 → noop
//     8) detach() → 解除监听
//     9) clearCount() 静态工具函数
//
//   注：避免 process.emit('uncaughtException')——vitest runner 自身会拦截并打印堆栈导致挂起。
//   用 CrashWatcher.trigger() 模拟崩溃触发（同一个 handleCrash 路径）。

import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrashWatcherEvent, CrashWatcherPayload } from './crash-watcher.ts';
import {
  type CrashWatcher,
  CrashWatcher as CrashWatcherClass,
  type CrashWatcherOptions,
  MAX_CRASH_STRIKES,
} from './crash-watcher.ts';
import type { RuntimeHandle } from './runtime-bootstrap.ts';
import { bootstrapRuntime } from './runtime-bootstrap.ts';

let dir = '';
let rt: RuntimeHandle | null = null;

beforeEach(async () => {
  dir = join(
    process.env['TEMP'] ?? process.cwd(),
    `shanhai-watcher-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  rt = await bootstrapRuntime({ dataDir: dir, forceMockEmbedding: true });
});

afterEach(async () => {
  if (rt) {
    try {
      await rt.shutdown();
    } catch {
      // ignore
    }
    rt = null;
  }
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

function attachCollecting(w: CrashWatcher): CrashWatcherPayload[] {
  const collected: CrashWatcherPayload[] = [];
  // §0.4 测试需要替换 opts.onEvent；用强类型旁路（不暴露在公开 API）
  const internalOpts = w as unknown as { opts: { onEvent?: CrashWatcherOptions['onEvent'] } };
  internalOpts.opts.onEvent = (_e: CrashWatcherEvent, p: CrashWatcherPayload): void => {
    collected.push(p);
  };
  return collected;
}

describe('CrashWatcher — §19 M5-06', () => {
  it('MAX_CRASH_STRIKES === 3', () => {
    expect(MAX_CRASH_STRIKES).toBe(3);
  });

  it('trigger uncaughtException → capture 落盘 + onEvent recovered', async () => {
    const w = new CrashWatcherClass({ dataDir: dir });
    w.attach(rt!);
    const collected = attachCollecting(w);
    await w.trigger('uncaughtException', new Error('synthetic'));
    w.detach();

    // crash 目录应有 1 个文件
    const crashDir = join(dir, 'crashes');
    expect(existsSync(crashDir)).toBe(true);
    const files = readdirSync(crashDir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBe(1);

    // count 文件应为 1
    expect(CrashWatcherClass.readCount(dir)).toBe(1);

    // 第一崩溃是 recovered
    expect(collected.length).toBe(1);
    expect(collected[0]?.restarted).toBe(true);
    expect(collected[0]?.crashCount).toBe(1);
  });

  it('连续 3 次崩溃 → 第 3 次 stop + 不再 emit recovered', async () => {
    const w = new CrashWatcherClass({ dataDir: dir });
    w.attach(rt!);
    const collected = attachCollecting(w);

    await w.trigger('uncaughtException', new Error('crash 1'));
    await w.trigger('uncaughtException', new Error('crash 2'));
    await w.trigger('uncaughtException', new Error('crash 3'));
    w.detach();

    // 第 1、2 次是 recovered，第 3 次是 stop
    expect(collected.length).toBe(3);
    expect(collected[0]?.restarted).toBe(true);
    expect(collected[1]?.restarted).toBe(true);
    expect(collected[2]?.restarted).toBe(false);
    expect(collected[2]?.crashCount).toBe(3);
  });

  it('stopped 后再触发 → noop（不重试）', async () => {
    const w = new CrashWatcherClass({ dataDir: dir });
    w.attach(rt!);
    const collected = attachCollecting(w);

    await w.trigger('uncaughtException', new Error('1'));
    await w.trigger('uncaughtException', new Error('2'));
    await w.trigger('uncaughtException', new Error('3'));
    // 第 4 次应被忽略
    await w.trigger('uncaughtException', new Error('4'));

    w.detach();
    expect(collected.length).toBe(3);
  });

  it('crash count 持久化在 <dataDir>/runtime.crash-count（重启后保留）', async () => {
    const w1 = new CrashWatcherClass({ dataDir: dir });
    w1.attach(rt!);
    await w1.trigger('uncaughtException', new Error('crash 1'));
    w1.detach();

    expect(CrashWatcherClass.readCount(dir)).toBe(1);

    // 新 watcher 接着读 count（不重置）
    const w2 = new CrashWatcherClass({ dataDir: dir });
    w2.attach(rt!);
    await w2.trigger('uncaughtException', new Error('crash 2'));
    w2.detach();

    expect(CrashWatcherClass.readCount(dir)).toBe(2);
  });

  it('markColdStartSucceeded → 清零 count', async () => {
    const w = new CrashWatcherClass({ dataDir: dir });
    w.attach(rt!);
    await w.trigger('uncaughtException', new Error('x'));
    expect(CrashWatcherClass.readCount(dir)).toBe(1);

    w.markColdStartSucceeded();
    expect(CrashWatcherClass.readCount(dir)).toBe(0);
    w.detach();
  });

  it('onBeforeRestart 返回 stop → 立即 stop + 不重启', async () => {
    const w = new CrashWatcherClass({
      dataDir: dir,
      onBeforeRestart: () => 'stop',
    });
    w.attach(rt!);
    const collected = attachCollecting(w);
    await w.trigger('uncaughtException', new Error('a'));
    w.detach();

    expect(collected.length).toBe(1);
    expect(collected[0]?.restarted).toBe(false);
  });

  it('onBeforeRestart 抛错 → 视为 stop', async () => {
    const w = new CrashWatcherClass({
      dataDir: dir,
      onBeforeRestart: () => {
        throw new Error('hook failed');
      },
    });
    w.attach(rt!);
    const collected = attachCollecting(w);
    await w.trigger('uncaughtException', new Error('a'));
    w.detach();

    expect(collected[0]?.restarted).toBe(false);
  });

  it('onBeforeRestart 返回 restart → 调 runtime.shutdown（不抛错）', async () => {
    const w = new CrashWatcherClass({
      dataDir: dir,
      onBeforeRestart: () => 'restart',
    });
    w.attach(rt!);
    const collected = attachCollecting(w);
    await w.trigger('uncaughtException', new Error('a'));
    w.detach();

    expect(collected[0]?.restarted).toBe(true);
    expect(rt?.state()).toBe('exited');
  });

  it('payload.crashCount 单调递增', async () => {
    const w = new CrashWatcherClass({ dataDir: dir });
    w.attach(rt!);
    const collected = attachCollecting(w);
    await w.trigger('uncaughtException', new Error('1'));
    await w.trigger('uncaughtException', new Error('2'));
    w.detach();

    expect(collected[0]?.crashCount).toBe(1);
    expect(collected[1]?.crashCount).toBe(2);
  });

  it('payload.lastCrashFile 写入路径或 null', async () => {
    const w = new CrashWatcherClass({ dataDir: dir });
    w.attach(rt!);
    const collected = attachCollecting(w);
    await w.trigger('uncaughtException', new Error('x'));
    w.detach();

    expect(collected[0]?.lastCrashFile).not.toBeNull();
    expect(collected[0]?.lastCrashFile).toMatch(/crashes[/\\]crash-/);
  });

  it('clearCount() 静态工具：写文件不存在 → noop', () => {
    CrashWatcherClass.clearCount(dir);
    expect(CrashWatcherClass.readCount(dir)).toBe(0);
  });

  it('currentRuntime 为 null 时 trigger → noop', async () => {
    const w = new CrashWatcherClass({ dataDir: dir });
    // 不 attach
    await w.trigger('uncaughtException', new Error('x'));
    expect(CrashWatcherClass.readCount(dir)).toBe(0);
  });
});
