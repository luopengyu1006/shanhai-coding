import type { DbHandle } from '../db/connection.ts';

// better-sqlite3 命名参数要求对象键为「裸名」（SQL 写 $id，绑定键须为 id）。
// 本仓库统一使用 $ 前缀键，故在此集中剥离 $/:/@ 前缀，保持调用方约定不变。
function normalizeParams(params: Record<string, unknown>): Record<string, unknown> {
  let prefixed = false;
  for (const key of Object.keys(params)) {
    const c = key.charCodeAt(0);
    if (c === 36 || c === 58 || c === 64) {
      prefixed = true;
      break;
    }
  }
  if (!prefixed) return params;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    const c = key.charCodeAt(0);
    out[c === 36 || c === 58 || c === 64 ? key.slice(1) : key] = value;
  }
  return out;
}

export abstract class Repository {
  protected readonly db: DbHandle;

  constructor(db: DbHandle) {
    this.db = db;
  }

  protected all<TRow>(sql: string, params: Record<string, unknown> = {}): TRow[] {
    return this.db.prepare(sql).all(normalizeParams(params)) as unknown as TRow[];
  }

  protected get<TRow>(sql: string, params: Record<string, unknown> = {}): TRow | undefined {
    return this.db.prepare(sql).get(normalizeParams(params)) as unknown as TRow | undefined;
  }

  protected run(
    sql: string,
    params: Record<string, unknown> = {},
  ): { changes: number; lastInsertRowid: number | bigint } {
    const info = this.db.prepare(sql).run(normalizeParams(params));
    return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
  }

  protected exec(sql: string): void {
    this.db.exec(sql);
  }
}
