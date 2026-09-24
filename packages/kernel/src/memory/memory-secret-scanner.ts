// SPEC §7.6 / §11.6 / §19 M3-14 — 记忆写入密钥扫描拦截
//   §7.6 守则 4：禁止写入密钥/凭据
//   §11.6 隐私断言：guard 完整正则 + 熵检测
//   §15.5 第 6 项：默认配置零出站；redact 不漏
//
// 三层防御：
//   1) 正则匹配 — guard 的 SECRET_PATTERNS（OpenAI / GitHub / Slack / AWS / JWT / 私钥 等 7 类）
//   2) 高熵串检测 — 40+ 字符且 entropy > 4.5 的 base64/hex 候选
//   3) KV 字段检测 — api_key/secret/token/password 等键值对模式
//
// §3.2 DI：scanMemoryContent 是纯函数，不依赖文件系统；可被 MemoryService.write 前置调用

import type { MemoryWriteInput } from '@shanhai/contracts';

// ─── 1. 检测结果 ────────────────────────────────────
export type SecretPatternKind =
  | 'openai'
  | 'github'
  | 'slack'
  | 'aws'
  | 'private_key'
  | 'jwt'
  | 'generic_kv'
  | 'high_entropy';

export interface SecretHit {
  kind: SecretPatternKind;
  /** 命中的子串（已 redact） */
  redacted: string;
  /** 在 content 中的偏移（字符） */
  index: number;
  /** 命中长度（用于调试） */
  length: number;
  /** §11.6 entropy score（仅 high_entropy） */
  entropy?: number;
}

// ─── 2. 正则（与 guard secret-store SECRET_PATTERNS 对齐）───────────────────
const REGEX_PATTERNS: ReadonlyArray<{
  kind: SecretPatternKind;
  re: RegExp;
  redaction: string;
}> = [
  { kind: 'openai', re: /sk-[A-Za-z0-9_-]{20,}/g, redaction: '<REDACTED:OPENAI_KEY>' },
  {
    kind: 'github',
    re: /\b(ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9]{16,}/g,
    redaction: '<REDACTED:GITHUB_TOKEN>',
  },
  { kind: 'slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, redaction: '<REDACTED:SLACK_TOKEN>' },
  { kind: 'aws', re: /\bAKIA[0-9A-Z]{16}\b/g, redaction: '<REDACTED:AWS_ACCESS_KEY>' },
  {
    kind: 'private_key',
    re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]+?-----END (RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    redaction: '<REDACTED:PRIVATE_KEY>',
  },
  {
    kind: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    redaction: '<REDACTED:JWT>',
  },
  {
    kind: 'generic_kv',
    re: /(?i)(api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*([^\s,;"]{6,})/g,
    redaction: '<REDACTED:KV>',
  },
];

// ─── 3. 高熵检测（Shannon entropy）────────────────────
// §11.6 entropy 阈值：4.5（足够区分 base64/hex 与自然语言）
const ENTROPY_THRESHOLD = 4.5;
const MIN_HIGH_ENTROPY_LEN = 40;

function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  const len = s.length;
  for (const c of counts.values()) {
    const p = c / len;
    h -= p * Math.log2(p);
  }
  return h;
}

// 候选：连续非空白字符串 ≥ 40 字符
function scanHighEntropy(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const re = /\S{40,}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const candidate = m[0];
    const entropy = shannonEntropy(candidate);
    if (entropy >= ENTROPY_THRESHOLD) {
      hits.push({
        kind: 'high_entropy',
        redacted:
          candidate.length > 12 ? `${candidate.slice(0, 4)}…${candidate.slice(-4)}` : candidate,
        index: m.index,
        length: candidate.length,
        entropy,
      });
    }
  }
  return hits;
}

// ─── 4. 顶层扫描 ─────────────────────────────────────
export interface MemoryScanOptions {
  /** 关掉熵检测（默认 true） */
  enableHighEntropy?: boolean;
  /** 自定义 entropy 阈值（默认 4.5） */
  entropyThreshold?: number;
  /** 自定义最小长度（默认 40） */
  minHighEntropyLength?: number;
  /** 关掉 KV 检测（默认 false） */
  disableGenericKv?: boolean;
}

export interface MemoryScanResult {
  hits: SecretHit[];
  /** 是否含至少一个命中（write 应该拒收） */
  hasSecret: boolean;
  /** 命中的去重 kinds（用于 telemetry） */
  kinds: SecretPatternKind[];
}

export function scanMemoryContent(content: string, opts: MemoryScanOptions = {}): MemoryScanResult {
  const hits: SecretHit[] = [];
  const kinds = new Set<SecretPatternKind>();

  // 1) 正则匹配
  for (const { kind, re, redaction } of REGEX_PATTERNS) {
    if (opts.disableGenericKv && kind === 'generic_kv') continue;
    const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = r.exec(content))) {
      hits.push({
        kind,
        redacted: m[0].length > 12 ? redaction : m[0],
        index: m.index,
        length: m[0].length,
      });
      kinds.add(kind);
    }
  }

  // 2) 高熵检测
  if (opts.enableHighEntropy !== false) {
    const threshold = opts.entropyThreshold ?? ENTROPY_THRESHOLD;
    const minLen = opts.minHighEntropyLength ?? MIN_HIGH_ENTROPY_LEN;
    const entropyHits = scanHighEntropy(content).filter(
      (h) => (h.entropy ?? 0) >= threshold && h.length >= minLen,
    );
    for (const h of entropyHits) {
      hits.push(h);
      kinds.add(h.kind);
    }
  }

  return {
    hits,
    hasSecret: hits.length > 0,
    kinds: [...kinds],
  };
}

// ─── 5. write 前置守门 ───────────────────────────────
// §7.6 守则 4：write() 调用前必须通过 scanMemoryContent
export interface MemoryWriteGuardResult {
  ok: boolean;
  scan: MemoryScanResult;
  /** 拒绝原因（ok=false 时） */
  reason?: string;
}

export function guardMemoryWrite(
  input: MemoryWriteInput,
  opts?: MemoryScanOptions,
): MemoryWriteGuardResult {
  const pieces: string[] = [input.content];
  if (input.detail) pieces.push(input.detail);

  const allHits: SecretHit[] = [];
  const allKinds = new Set<SecretPatternKind>();
  for (const text of pieces) {
    const r = scanMemoryContent(text, opts);
    allHits.push(...r.hits);
    for (const k of r.kinds) allKinds.add(k);
  }
  const scan: MemoryScanResult = {
    hits: allHits,
    hasSecret: allHits.length > 0,
    kinds: [...allKinds],
  };
  if (scan.hasSecret) {
    return {
      ok: false,
      scan,
      reason: `memory content contains ${scan.kinds.join(', ')}`,
    };
  }
  return { ok: true, scan };
}

// ─── 6. redact 输出（用于日志清洗）─────────────────
// 不修改 MemoryEntry，只生成可安全记录的字符串
export function redactMemoryContent(content: string): string {
  const r = scanMemoryContent(content, { enableHighEntropy: false });
  let out = content;
  // 按 index 倒序替换，避免偏移错位
  const sorted = [...r.hits].sort((a, b) => b.index - a.index);
  for (const h of sorted) {
    out = out.slice(0, h.index) + h.redacted + out.slice(h.index + h.length);
  }
  return out;
}

// ─── 7. 工厂 ────────────────────────────────────────
export function createMemorySecretScanner(
  opts?: MemoryScanOptions,
): (text: string) => MemoryScanResult {
  return (text: string) => scanMemoryContent(text, opts);
}
