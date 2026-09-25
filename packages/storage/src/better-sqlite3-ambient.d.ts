// better-sqlite3 没有内置 .d.ts。
declare module 'better-sqlite3' {
  export type BindParameters = unknown[] | Record<string, unknown> | undefined;
  export type Row = Record<string, unknown>;

  export interface RunResult {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  export interface Statement<TRow = Row, TParams = BindParameters> {
    bind(...params: TParams extends unknown[] ? TParams : never): Statement<TRow, TParams>;
    run(...params: TParams extends unknown[] ? TParams : never): RunResult;
    get(...params: TParams extends unknown[] ? TParams : never): TRow | undefined;
    all(...params: TParams extends unknown[] ? TParams : never): TRow[];
    raw(...params: TParams extends unknown[] ? TParams : never): unknown[];
    pluck(): Statement<unknown, TParams>;
    expand(): Statement<TRow, TParams>;
    source: string;
  }

  export interface DatabaseOptions {
    readonly?: boolean;
    fileMustExist?: boolean;
  }

  // 类声明同时提供值与实例类型：具名 `Database`（类型位）与默认导出（构造器）共用同一份声明，
  // 避免 interface + class 声明合并被 lint 判为重复声明。
  export default class Database {
    constructor(filename: string, options?: DatabaseOptions);
    prepare<TParams = unknown[], TRow = Row>(sql: string): Statement<TRow, TParams>;
    exec(sql: string): void;
    transaction<T>(fn: () => T): () => T;
    pragma(source: string): unknown;
    loadExtension(path: string, entryPoint?: string): void;
    close(): void;
  }

  export { Database };
}
