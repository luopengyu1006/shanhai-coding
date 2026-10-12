// SPEC §19 M3-02 验收第 5 条 / P1-A / ADR-0058 — API embedding 用户同意持久化
//
//   §15.5 隐私断言：API embedding 会把 query / corpus 文本出站到第三方模型服务
//   （OpenAI / Cohere / 等）；属于 §15.5 第 5 条「API embedding 首次启用有隐私确认弹窗」场景。
//
//   本卡只落「基础机制层」：JSON 文件持久化 `<dataDir>/embeddings/consent.json`。
//   renderer dialog（PrivacyConsentDialog 组件）/ IPC 通道留 v2 后续卡（与桌面装配
//   一起做）。caller 现在直接调 `writeConsent(dataDir, record)` 模拟用户确认。
//
//   §3.2 分层：consent-store 在 storage 包；kernel / cli / desktop 都可依赖 storage。
//   §0.1 hard rule 5：ConsentedEmbeddingBackend / ConsentRecord 类型在 contracts。
//
//   schema（v1）：
//   {
//     "version": 1,
//     "consents": {
//       "api-embedding": {
//         "granted": true,
//         "grantedAt": "2026-10-13T...",
//         "endpoint": "https://api.openai.com/v1/embeddings" | null,
//         "purpose": "semantic-search"  // §5.6 dual-mode 的 purpose
//       }
//     }
//   }

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

// ─── types ────────────────────────────────────────────────────────────────

export const CONSENT_FILE_VERSION = 1;

export const EmbeddingConsentKind = {
  API_EMBEDDING: 'api-embedding',
} as const;
export type EmbeddingConsentKind = (typeof EmbeddingConsentKind)[keyof typeof EmbeddingConsentKind];

export interface ConsentRecord {
  granted: boolean;
  /** ISO 8601 timestamp; 缺省 = file mtime（迁移兼容） */
  grantedAt: string;
  /** 同意的 API endpoint（null = 通用同意） */
  endpoint: string | null;
  /** §5.6 dual-mode purpose（query / passage / 等） */
  purpose: string | null;
}

export interface ConsentFileV1 {
  version: 1;
  consents: Record<string, ConsentRecord>;
}

// zod schema（§0.1 hard rule 5 严格类型）
const consentRecordSchema = z.object({
  granted: z.boolean(),
  grantedAt: z.string().min(1),
  endpoint: z.string().nullable(),
  purpose: z.string().nullable(),
});
const consentFileV1Schema = z.object({
  version: z.literal(1),
  consents: z.record(z.string(), consentRecordSchema),
});

// ─── I/O ──────────────────────────────────────────────────────────────────

export function resolveConsentPath(dataDir: string): string {
  return join(dataDir, 'embeddings', 'consent.json');
}

/**
 * 读取 `<dataDir>/embeddings/consent.json` 并 zod 校验。
 * - 文件不存在 → 返 `{}`（caller 视同未授权）
 * - 文件存在但 schema 非法 / version 不匹配 → 抛错（§5.6.4 / §15.5「不静默修复」；
 *   caller 应迁移或显式覆盖）
 */
export function readConsent(dataDir: string): ConsentFileV1 {
  const p = resolveConsentPath(dataDir);
  if (!existsSync(p)) return { version: CONSENT_FILE_VERSION, consents: {} };
  const raw = readFileSync(p, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `EmbeddingConsentStore: failed to JSON.parse consent file at ${p}: ${(err as Error).message}`,
    );
  }
  const validated = consentFileV1Schema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(
      `EmbeddingConsentStore: consent file at ${p} failed schema validation: ${validated.error.message}`,
    );
  }
  return validated.data;
}

/**
 * 原子写：先写 `<dest>.tmp` 再 rename，避免半写文件被读。
 * caller 负责在调用前确认用户授权（§15.5 / §0.4 显式失败）。
 */
export function writeConsent(
  dataDir: string,
  record: ConsentRecord,
  kind: EmbeddingConsentKind = EmbeddingConsentKind.API_EMBEDDING,
): ConsentFileV1 {
  const dest = resolveConsentPath(dataDir);
  const current = (() => {
    try {
      return readConsent(dataDir);
    } catch {
      // schema 非法 → 拒绝覆盖（§5.6.4）；caller 需手动迁移或显式 reset
      throw new Error(
        `EmbeddingConsentStore: refusing to overwrite invalid consent file at ${dest}; caller must reset explicitly`,
      );
    }
  })();
  const next: ConsentFileV1 = {
    version: CONSENT_FILE_VERSION,
    consents: { ...current.consents, [kind]: record },
  };
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  // 原子 rename：同 fs 内 = atomic
  renameSync(tmp, dest);
  return next;
}

/**
 * 撤销某 kind 的 consent（caller 显式调用；不自动撤销）
 * 用于用户主动关闭 API embedding 时的清理路径。
 */
export function revokeConsent(
  dataDir: string,
  kind: EmbeddingConsentKind = EmbeddingConsentKind.API_EMBEDDING,
): ConsentFileV1 {
  const current = readConsent(dataDir);
  if (!(kind in current.consents)) return current;
  const next: ConsentFileV1 = {
    version: CONSENT_FILE_VERSION,
    consents: { ...current.consents },
  };
  delete next.consents[kind];
  const dest = resolveConsentPath(dataDir);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  renameSync(tmp, dest);
  return next;
}

/**
 * §0.10 守门 — 当 consent 缺失或 granted=false → 返 false；
 * 仅在 record.granted=true 时返 true（§15.5 / §0.4 显式）。
 */
export function hasApiEmbeddingConsent(dataDir: string): boolean {
  try {
    const file = readConsent(dataDir);
    const rec = file.consents[EmbeddingConsentKind.API_EMBEDDING];
    return rec !== undefined && rec.granted === true;
  } catch {
    return false;
  }
}
