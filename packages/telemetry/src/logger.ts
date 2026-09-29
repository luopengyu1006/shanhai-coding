import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogRecord {
  ts: string;
  level: LogLevel;
  msg: string;
  [k: string]: unknown;
}

export interface LoggerOptions {
  filePath: string;
  redactKeys: string[];
  retentionDays: number;
  minLevel?: LogLevel;
  onError?: (e: unknown) => void;
}

const DEFAULT_REDACT_KEYS = ['apiKey', 'token', 'secret', 'password', 'authorization', 'cookie'];

function redact(value: unknown, redactKeys: ReadonlySet<string>): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, redactKeys));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      if (redactKeys.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redact(obj[k], redactKeys);
      }
    }
    return out;
  }
  return value;
}

export class Logger {
  private readonly redactKeys: ReadonlySet<string>;
  private readonly minLevel: number;
  private readonly onError?: (e: unknown) => void;
  private currentDate: string;

  constructor(private readonly opts: LoggerOptions) {
    this.redactKeys = new Set(
      [...DEFAULT_REDACT_KEYS, ...opts.redactKeys].map((k) => k.toLowerCase()),
    );
    this.minLevel = LEVEL_ORDER[opts.minLevel ?? 'info'];
    this.currentDate = todayStr();
    this.ensureDir();
  }

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.write('debug', msg, fields);
  }
  info(msg: string, fields?: Record<string, unknown>): void {
    this.write('info', msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>): void {
    this.write('warn', msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>): void {
    this.write('error', msg, fields);
  }

  rotateIfNeeded(): void {
    const today = todayStr();
    if (today !== this.currentDate) {
      this.currentDate = today;
      this.gc();
    }
  }

  gc(): number {
    const dir = dirname(this.opts.filePath);
    if (!existsSync(dir)) return 0;
    const cutoff = Date.now() - this.opts.retentionDays * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const name of readdirSync(dir)) {
      const p = `${dir}/${name}`;
      try {
        const st = statSync(p);
        if (st.isFile() && st.mtimeMs < cutoff) {
          unlinkSync(p);
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
    return removed;
  }

  private ensureDir(): void {
    const dir = dirname(this.opts.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  private write(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < this.minLevel) return;
    this.rotateIfNeeded();
    const rec: LogRecord = {
      ts: new Date().toISOString(),
      level,
      msg,
      ...(fields ?? {}),
    };
    const redacted = redact(rec, this.redactKeys);
    const line = `${JSON.stringify(redacted)}\n`;
    const placeholder = '$' + '{date}';
    const filePath = this.opts.filePath.includes(placeholder)
      ? this.opts.filePath.replace(placeholder, this.currentDate)
      : this.opts.filePath;
    try {
      appendFileSync(filePath, line, 'utf-8');
    } catch (e) {
      if (this.onError) this.onError(e);
    }
  }
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}
