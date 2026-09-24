import type { Database as DatabaseT } from 'better-sqlite3';
import Database from 'better-sqlite3';

export type DbHandle = DatabaseT;

export interface OpenDbOptions {
  readonly: boolean;
  filePath: string;
  busyTimeoutMs?: number;
}

export function openDb(opts: OpenDbOptions): DbHandle {
  const db = new Database(opts.filePath, { readonly: opts.readonly, fileMustExist: false });
  if (!opts.readonly) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma(`busy_timeout = ${opts.busyTimeoutMs ?? 5000}`);
  }
  return db;
}

export function closeDb(db: DbHandle): void {
  db.close();
}

export function inTransaction<T>(db: DbHandle, fn: () => T): T {
  const wrapped = db.transaction(fn);
  return wrapped();
}

// SPEC §18.3 sqlite-vec 加载抽象
//   加载失败抛 E_VECTOR_BACKEND_UNAVAILABLE（由 VectorBackendUnavailableError 包装）
//   加载入口与 .dll/.dylib/.so 资源路径解耦：调用方负责把二进制放到
//   <userData>/native/sqlite-vec-<platform>.<ext>，本函数只负责 db.loadExtension()
//
// 注意：M3-01 当前**不引入 sqlite-vec npm 包**——SPEC §18.3「CI 三平台预编译并缓存」
// 由 M6-02 落地。本函数只声明接口与契约，由后续 M3-02/M6-02 在 platform-specific 路径
// 下提供真实 .dll/.dylib/.so 文件。
export interface SqliteVecExtensionOptions {
  // 调用方提供已定位到本平台的 loadable extension 绝对路径
  extensionPath: string;
  // 入口函数名（sqlite-vec 默认 "sqlite3_vec_init"）
  entryPoint?: string;
}

// 加载失败时抛的标准化错误：上层把它转为 VectorBackendUnavailableError
export class SqliteVecLoadError extends Error {
  override readonly name: string;
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'SqliteVecLoadError';
    if (cause !== undefined) this.cause = cause;
  }
}

export function loadSqliteVecExtension(
  db: DbHandle,
  opts: SqliteVecExtensionOptions,
): { entryPoint: string } {
  // better-sqlite3 的 loadExtension 是同步抛异常的——try/catch 包成 Result-style
  // 的异常类，调用方决定如何转 ShanhaiError
  try {
    db.loadExtension(opts.extensionPath, opts.entryPoint ?? 'sqlite3_vec_init');
    return { entryPoint: opts.entryPoint ?? 'sqlite3_vec_init' };
  } catch (err) {
    throw new SqliteVecLoadError(
      `failed to load sqlite-vec extension from ${opts.extensionPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      err,
    );
  }
}

// §18.3 探测：sqlite-vec 是否已成功 load（vec0 虚拟表是否可创建）
//   不真正创建表，只 CREATE VIRTUAL TABLE ... USING vec0(...) 再 DROP；
//   这样避免残留。若失败返回 false，调用方应回落 cosine-js 后端。
export function detectSqliteVecLoaded(db: DbHandle): boolean {
  try {
    db.exec('CREATE VIRTUAL TABLE _shanhai_vec_probe USING vec0(vector float[1])');
    db.exec('DROP TABLE _shanhai_vec_probe');
    return true;
  } catch {
    return false;
  }
}
