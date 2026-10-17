// M5/M6（v1.87）— 记忆设置 IPC handler
//   三个 channel：
//     shanhai.memory.list            → 读取所有非 rejected 记忆（renderer 设置页面板展示）
//     shanhai.memory.setInjection   → 写入 { injectionEnabled: boolean } 到 <dataDir>/memory-settings.json
//     shanhai.memory.archiveStale   → 主动触发 M2 一次性清理（settings 页「清库存」按钮）
//   沿用 shanhai.window.* 范式（ipcMain.handle 直接挂、不走 IpcRouter）。
//   持久化文件：<dataDir>/memory-settings.json
//   注入开关：先看 settings 文件 → 再看 process.env.SHANHAI_MEMORY_INJECTION → 默认 false。
//   读取开关的同步入口：readMemoryInjectionEnabled(dataDir)（供 main.ts 启动时喂 runtime）。

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface MemoryEntryView {
  id: string;
  layer: string;
  kind: string;
  content: string;
  // §MemoryPanel-render-fix：可选 detail（kernel MemoryEntry.detail 是可选）
  detail?: string;
  status: string;
  confidence: number;
  hitCount: number;
  createdAt: string;
  updatedAt: string;
  // kernel MemoryEntry.source 是结构化对象（user_explicit / agent_reflection / ...
  // 5 种来源）；renderer MemoryPanel 渲染 "来源 <source.type>"
  source: string | { type: string; [k: string]: unknown };
  // renderer MemoryPanel 对 tags 调 .length / .map —— 必须保证是数组
  tags: string[];
}

export interface MemoryListResult {
  entries: MemoryEntryView[];
  totalActive: number;
  totalCandidate: number;
  totalPinned: number;
  totalArchived: number;
  injectionEnabled: boolean;
}

export interface MemorySettingsFile {
  injectionEnabled: boolean;
  // 一次性的 M2 清库存标记（执行后置 true，避免重复 archive）
  staleArchiveAppliedAt?: string;
  updatedAt: string;
}

const SETTINGS_FILENAME = 'memory-settings.json';

function readSettingsFile(dataDir: string): MemorySettingsFile | null {
  const path = join(dataDir, SETTINGS_FILENAME);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as MemorySettingsFile;
  } catch {
    return null;
  }
}

export function writeSettingsFile(dataDir: string, settings: MemorySettingsFile): void {
  const path = join(dataDir, SETTINGS_FILENAME);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2), 'utf-8');
}

/**
 * 同步读取注入开关。供 main.ts 启动 runtime 之前调。
 *   优先级：memory-settings.json > process.env.SHANHAI_MEMORY_INJECTION > false
 */
export function readMemoryInjectionEnabled(dataDir: string): boolean {
  const file = readSettingsFile(dataDir);
  if (file && typeof file.injectionEnabled === 'boolean') return file.injectionEnabled;
  const env = process.env['SHANHAI_MEMORY_INJECTION'];
  if (env === undefined) return false;
  return env === '1' || env.toLowerCase() === 'true' || env.toLowerCase() === 'on';
}

function readInjectionEnabled(dataDir: string): boolean {
  return readMemoryInjectionEnabled(dataDir);
}

export interface MemorySettingsHandlerDeps {
  dataDir: string;
  // 取得非 rejected 记忆列表（由 main.ts 注入一个 lambda 调用 runtime.memoryService.list）
  listEntries: (filter: { status?: string[]; limit?: number }) => MemoryEntryView[];
  // 触发 M2 批量 archive（由 main.ts 注入一个 lambda 调用 MemoryRepository.archiveStale）
  archiveStale: (opts?: { minContentChars?: number }) => { archivedIds: string[] };
  // §Settings-redesign（v1.91+）：批量硬删（not 归档）非 rejected 条目；
  //   lambda 内调 runtime.memoryService.purgeAll()，会走 store.remove + markdown 双写同步删。
  purgeAll: () => Promise<number>;
  // v1.92+（hot-toggle）：开关变更回调。
  //   handler 写盘后调用 next 通知调用方（desktop main.ts 持有可变变量），
  //   让下一次 assembleContext 立即按新值走 —— 不用重启 desktop。
  //   缺省不提供时降级为「仅持久化，重启后生效」（旧行为，向后兼容）。
  onInjectionChange?: (next: boolean) => void;
}

export function attachMemorySettingsIpc(
  deps: MemorySettingsHandlerDeps,
): {
  list: () => MemoryListResult;
  setInjection: (enabled: boolean) => { ok: true };
  archiveStale: () => { archived: number };
  purgeAll: () => Promise<{ removed: number }>;
} {
  return {
    list(): MemoryListResult {
      const all = deps.listEntries({});
      const pinned = all.filter((e) => e.status === 'pinned');
      const active = all.filter((e) => e.status === 'active');
      const candidate = all.filter((e) => e.status === 'candidate');
      const archived = all.filter((e) => e.status === 'archived');
      return {
        // 面板按层倒序：pinned → active → candidate → archived
        entries: [...pinned, ...active, ...candidate, ...archived].slice(0, 200),
        totalActive: active.length,
        totalCandidate: candidate.length,
        totalPinned: pinned.length,
        totalArchived: archived.length,
        injectionEnabled: readInjectionEnabled(deps.dataDir),
      };
    },
    setInjection(enabled: boolean): { ok: true } {
      const next = Boolean(enabled);
      const prev = readSettingsFile(deps.dataDir);
      const file: MemorySettingsFile = {
        injectionEnabled: next,
        ...(prev?.staleArchiveAppliedAt
          ? { staleArchiveAppliedAt: prev.staleArchiveAppliedAt }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      writeSettingsFile(deps.dataDir, file);
      // v1.92+（hot-toggle）：写盘后通知调用方同步内存里的可变变量。
      //   回调抛错不阻断 IPC 回包（旧行为是 ok: true，回包语义不变）。
      if (deps.onInjectionChange) {
        try {
          deps.onInjectionChange(next);
        } catch {
          // §0.1 hard rule 10：失败不抛；下次启动再读盘也能拿到正确值
        }
      }
      return { ok: true };
    },
    // §Settings-redesign（v1.91+）：清空全部 → 真的删，不只是归档。
    //   返回值带 { removed } 让 renderer 可以显示 "上次清空：删了 X 条" 反馈。
    async purgeAll(): Promise<{ removed: number }> {
      const removed = await deps.purgeAll();
      return { removed };
    },
    archiveStale(): { archived: number } {
      const out = deps.archiveStale({ minContentChars: 16 });
      // 标记本次执行过，避免启动时重复跑
      const prev = readSettingsFile(deps.dataDir);
      const file: MemorySettingsFile = {
        injectionEnabled: prev?.injectionEnabled ?? readInjectionEnabled(deps.dataDir),
        staleArchiveAppliedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      writeSettingsFile(deps.dataDir, file);
      return { archived: out.archivedIds.length };
    },
  };
}
