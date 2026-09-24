import type { DbHandle } from '../db/connection.ts';

export abstract class Repository {
  protected readonly db: DbHandle;

  constructor(db: DbHandle) {
    this.db = db;
  }

  protected all<TRow>(sql: string, params: Record<string, unknown> = {}): TRow[] {
    return this.db.prepare(sql).all(params) as unknown as TRow[];
  }

  protected get<TRow>(sql: string, params: Record<string, unknown> = {}): TRow | undefined {
    return this.db.prepare(sql).get(params) as unknown as TRow | undefined;
  }

  protected run(
    sql: string,
    params: Record<string, unknown> = {},
  ): { changes: number; lastInsertRowid: number | bigint } {
    const info = this.db.prepare(sql).run(params);
    return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
  }

  protected exec(sql: string): void {
    this.db.exec(sql);
  }
}
