// DeepSeek Harness 语义：Skills 目录热更新
//
//   监听全部搜索根目录（递归），文件变化后 debounce 触发一次 onChange（caller 重新 scan）。
//   目录可能在启动时还不存在（~/.dsh/skills、<workspace>/.dsh/skills），
//   因此 start() 会启动低频 resync，发现新建目录后自动补挂 watcher。
//
// §3.2 DI：watchFn 可注入（测试替身）；本模块不依赖 Electron / kernel。

import { type FSWatcher, watch } from 'node:fs';

export type SkillsWatchFn = (
  path: string,
  options: { recursive: boolean },
  listener: (eventType: string, filename: string | null) => void,
) => FSWatcher;

export interface SkillsWatcherOptions {
  dirs: readonly string[];
  onChange: () => void;
  /** 变化聚合窗口（毫秒）；缺省 300 */
  debounceMs?: number;
  /** 补挂不存在目录的周期（毫秒）；0 = 关闭；缺省 5000 */
  resyncMs?: number;
  /** 注入 fs.watch（测试用） */
  watchFn?: SkillsWatchFn;
  /** 挂载失败（目录不存在 / 权限）时回调；不抛出 */
  onError?: (dir: string, error: Error) => void;
}

export class SkillsWatcher {
  private readonly dirs: readonly string[];
  private readonly onChange: () => void;
  private readonly debounceMs: number;
  private readonly resyncMs: number;
  private readonly watchFn: SkillsWatchFn;
  private readonly onError: (dir: string, error: Error) => void;
  private readonly watchers = new Map<string, FSWatcher>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private resyncTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(opts: SkillsWatcherOptions) {
    this.dirs = opts.dirs;
    this.onChange = opts.onChange;
    this.debounceMs = opts.debounceMs ?? 300;
    this.resyncMs = opts.resyncMs ?? 5_000;
    this.watchFn = opts.watchFn ?? (watch as unknown as SkillsWatchFn);
    this.onError = opts.onError ?? (() => undefined);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.sync();
    if (this.resyncMs > 0) {
      this.resyncTimer = setInterval(() => this.sync(), this.resyncMs);
      // 不阻塞进程退出
      (this.resyncTimer as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    this.started = false;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.resyncTimer !== null) {
      clearInterval(this.resyncTimer);
      this.resyncTimer = null;
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    this.watchers.clear();
  }

  /** 为新增目录补挂 watcher；目录不存在时静默跳过（resync 会重试）。 */
  sync(): void {
    if (!this.started) return;
    for (const dir of this.dirs) {
      if (this.watchers.has(dir)) continue;
      try {
        const watcher = this.watchFn(dir, { recursive: true }, () => this.schedule());
        watcher.on?.('error', (error: unknown) => {
          const err = error instanceof Error ? error : new Error(String(error));
          this.watchers.delete(dir);
          try {
            watcher.close();
          } catch {
            // ignore
          }
          this.onError(dir, err);
        });
        this.watchers.set(dir, watcher);
      } catch (e) {
        this.onError(dir, e instanceof Error ? e : new Error(String(e)));
      }
    }
  }

  /** 当前已挂载的目录（测试 / 诊断用） */
  watchedDirs(): string[] {
    return [...this.watchers.keys()];
  }

  private schedule(): void {
    if (!this.started) return;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      try {
        this.onChange();
      } finally {
        // 变化可能创建了新技能目录 → 补挂 watcher（在 onChange 异步 reload 后也幂等）
        this.sync();
      }
    }, this.debounceMs);
    (this.debounceTimer as { unref?: () => void }).unref?.();
  }
}

export function createSkillsWatcher(opts: SkillsWatcherOptions): SkillsWatcher {
  return new SkillsWatcher(opts);
}
