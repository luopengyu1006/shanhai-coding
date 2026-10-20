// Skills 热更新 watcher：挂载 / debounce / 补挂 / 停止
import type { FSWatcher } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSkillsWatcher, type SkillsWatchFn } from './skills-watcher.ts';

interface FakeWatch {
  watchFn: SkillsWatchFn;
  emit(dir: string): void;
  closed: string[];
}

function makeFakeWatch(opts: { failDirs?: readonly string[] } = {}): FakeWatch {
  const listeners = new Map<string, (event: string, filename: string | null) => void>();
  const closed: string[] = [];
  const failDirs = new Set(opts.failDirs ?? []);
  const watchFn: SkillsWatchFn = (dir, _options, listener) => {
    if (failDirs.has(dir)) {
      const err = new Error(`ENOENT: ${dir}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    listeners.set(dir, listener);
    return {
      close() {
        closed.push(dir);
        listeners.delete(dir);
      },
      on() {
        return this;
      },
    } as unknown as FSWatcher;
  };
  return {
    watchFn,
    emit(dir: string) {
      listeners.get(dir)?.('change', 'SKILL.md');
    },
    closed,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SkillsWatcher', () => {
  it('start 挂载所有目录；事件经 debounce 只触发一次；stop 关闭全部', () => {
    vi.useFakeTimers();
    const fake = makeFakeWatch();
    const onChange = vi.fn();
    const watcher = createSkillsWatcher({
      dirs: ['/a', '/b'],
      onChange,
      watchFn: fake.watchFn,
      debounceMs: 300,
      resyncMs: 0,
    });

    watcher.start();
    expect(watcher.watchedDirs().sort()).toEqual(['/a', '/b']);

    fake.emit('/a');
    fake.emit('/a');
    fake.emit('/b');
    expect(onChange).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(onChange).toHaveBeenCalledTimes(1);

    watcher.stop();
    expect(fake.closed.sort()).toEqual(['/a', '/b']);
    expect(watcher.watchedDirs()).toEqual([]);
  });

  it('目录挂载失败 → onError，其余目录照常挂载', () => {
    const fake = makeFakeWatch({ failDirs: ['/missing'] });
    const onError = vi.fn();
    const watcher = createSkillsWatcher({
      dirs: ['/missing', '/ok'],
      onChange: () => undefined,
      watchFn: fake.watchFn,
      debounceMs: 10,
      resyncMs: 0,
      onError,
    });

    watcher.start();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBe('/missing');
    expect(watcher.watchedDirs()).toEqual(['/ok']);
    watcher.stop();
  });

  it('stop 后事件不再触发 onChange', () => {
    vi.useFakeTimers();
    const fake = makeFakeWatch();
    const onChange = vi.fn();
    const watcher = createSkillsWatcher({
      dirs: ['/a'],
      onChange,
      watchFn: fake.watchFn,
      debounceMs: 300,
      resyncMs: 0,
    });
    watcher.start();
    watcher.stop();
    fake.emit('/a');
    vi.advanceTimersByTime(1000);
    expect(onChange).not.toHaveBeenCalled();
  });
});
