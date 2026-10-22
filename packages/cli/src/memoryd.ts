// P5 — memoryd 进程入口（CLI: `shanhai memory daemon`）
//
//   用法：
//     shanhai memory daemon --db <data.sqlite> --pipe <name> [--token <token>]
//
//   Windows 默认 pipe：\\.\pipe\shanhai-memory
//   Unix 默认 socket：<dataDir>/memory.sock
//
//   职责：单写者打开 SQLite（WAL），对外提供 recall / write / feedback / why /
//   consolidate / reviewQueue。Pack 编译仍由主进程负责，避免双写缓存前缀。

import { randomBytes } from 'node:crypto';
import {
  createMemoryDaemonHandler,
  createMemoryService,
  DefaultMarkdownWriter,
  MemoryConsolidationService,
  MemoryDaemon,
  MemoryStore,
  NodeFileSystem,
  WorkingMemoryService,
} from '@shanhai/kernel';
import {
  closeDb,
  MemoryGovernanceRepository,
  MemoryRepository,
  MemorySearchRepository,
  openDb,
  runMigrations,
  WorkingMemoryRepository,
} from '@shanhai/storage';

export interface MemorydOptions {
  dbPath: string;
  pipePath: string;
  token?: string;
  // markdown 双写根目录；默认与 DB 同目录下的 memory/
  memoryRoot?: string;
}

export interface MemorydHandle {
  pipePath: string;
  token: string;
  close: () => Promise<void>;
}

export function defaultMemorydPipe(dataDir: string): string {
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\shanhai-memory'
    : `${dataDir.replace(/\/+$/, '')}/memory.sock`;
}

export async function startMemoryd(options: MemorydOptions): Promise<MemorydHandle> {
  const db = openDb({ filePath: options.dbPath, readonly: false });
  try {
    runMigrations(db);
    const repo = new MemoryRepository(db);
    const search = new MemorySearchRepository(db);
    const governance = new MemoryGovernanceRepository(db);
    const root = options.memoryRoot ?? `${options.dbPath.replace(/[\\/][^\\/]+$/, '')}/memory`;
    const store = new MemoryStore(repo, new DefaultMarkdownWriter(new NodeFileSystem()), {
      root,
      fts: search,
    });
    const working = new WorkingMemoryService(new WorkingMemoryRepository(db));
    const consolidation = new MemoryConsolidationService({
      store,
      repo,
      search,
      governance,
    });
    const memoryService = createMemoryService({
      store,
      repo,
      working,
      search,
      governance,
      consolidation,
    });
    search.ensureFtsIndexed();

    const token = options.token ?? randomBytes(24).toString('hex');
    const daemon = new MemoryDaemon({
      pipePath: options.pipePath,
      token,
      handle: createMemoryDaemonHandler(memoryService),
    });
    await daemon.start();
    return {
      pipePath: options.pipePath,
      token,
      async close() {
        await daemon.close();
        closeDb(db);
      },
    };
  } catch (e) {
    closeDb(db);
    throw e;
  }
}
