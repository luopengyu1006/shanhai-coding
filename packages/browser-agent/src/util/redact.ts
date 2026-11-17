export const REDACTED = '[REDACTED]';

/**
 * 凭证脱敏器。只有显式注册的明文才会被替换，避免误伤普通日志。
 * 规则：长度 < 4 的值不注册（避免把 "a" 这类常见字符全量替换），
 * 但空串/短串本身也不应作为凭证使用。
 */
export class Redactor {
  private readonly secrets = new Set<string>();

  add(secret: string): void {
    if (secret.length >= 4) this.secrets.add(secret);
  }

  addAll(secrets: readonly string[]): void {
    for (const secret of secrets) this.add(secret);
  }

  delete(secret: string): void {
    this.secrets.delete(secret);
  }

  clear(): void {
    this.secrets.clear();
  }

  has(secret: string): boolean {
    return this.secrets.has(secret);
  }

  redact(input: string): string {
    if (this.secrets.size === 0) return input;
    let output = input;
    // 长 secret 优先替换，避免短 secret 先替换后破坏长 secret 的匹配。
    const ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    for (const secret of ordered) {
      output = output.split(secret).join(REDACTED);
    }
    return output;
  }

  redactDeep(value: unknown): unknown {
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map((item) => this.redactDeep(item));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = this.redactDeep(item);
      return out;
    }
    return value;
  }
}

/** 常见密钥类字段名，用于在日志/trace 中兜底打码。 */
const SECRET_KEY_PATTERN = /(pass(word|wd)?|secret|token|api[-_]?key|authorization|cookie)/iu;

export function redactRecord(
  record: Record<string, unknown>,
  redactor: Redactor,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (SECRET_KEY_PATTERN.test(key) && typeof value === 'string') {
      out[key] = REDACTED;
      continue;
    }
    out[key] = redactValue(value, redactor);
  }
  return out;
}

/** 递归处理：secret 类字段名在任意嵌套层级都会被打码，其余值交给已注册凭证脱敏。 */
function redactValue(value: unknown, redactor: Redactor): unknown {
  if (Array.isArray(value)) return value.map((item) => redactValue(item, redactor));
  if (value !== null && typeof value === 'object') {
    return redactRecord(value as Record<string, unknown>, redactor);
  }
  return redactor.redactDeep(value);
}
