import { REDACTED, Redactor, redactRecord } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  redactor?: Redactor;
  scope?: string;
  /** 测试注入；默认写 stderr（stdout 属于 MCP 协议通道，绝不能污染）。 */
  sink?: (line: string) => void;
}

function defaultSink(line: string): void {
  process.stderr.write(`${line}\n`);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const redactor = options.redactor ?? new Redactor();
  const sink = options.sink ?? defaultSink;
  const scope = options.scope ?? 'browser';

  const write = (entryLevel: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (LEVEL_WEIGHT[entryLevel] < LEVEL_WEIGHT[level]) return;
    const payload: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: entryLevel,
      scope,
      message: redactor.redact(message),
    };
    if (meta !== undefined) payload['meta'] = redactMeta(meta, redactor);
    let line: string;
    try {
      line = JSON.stringify(payload);
    } catch {
      line = JSON.stringify({ ...payload, meta: REDACTED });
    }
    sink(line);
  };

  return {
    debug: (message, meta) => write('debug', message, meta),
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta),
    child: (childScope) => createLogger({ level, redactor, sink, scope: `${scope}:${childScope}` }),
  };
}

function redactMeta(meta: Record<string, unknown>, redactor: Redactor): unknown {
  // 两层防护：已注册凭证的深度替换 + secret 类字段名的模式化打码（password/token/cookie 等）。
  return redactRecord(meta, redactor);
}

/** 测试与工具用：收集日志行。 */
export function createMemoryLoggerSink(): { lines: string[]; sink: (line: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    sink: (line) => {
      lines.push(line);
    },
  };
}
