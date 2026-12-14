// SPEC §7.6 / §11.6 / §19 M3-14 — memory-secret-scanner 单测
//   覆盖：
//     1. 正则：OpenAI / GitHub / Slack / AWS / JWT / 私钥 / KV 字段
//     2. 高熵串（base64/hex）拦截
//     3. 中文 / 普通文本 → 不误报
//     4. guardMemoryWrite: content + detail 合并扫描
//     5. redactMemoryContent: 按 index 倒序替换

import type { MemoryKind, MemoryLayer, MessageId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  createMemorySecretScanner,
  guardMemoryWrite,
  redactMemoryContent,
  scanMemoryContent,
} from './memory-secret-scanner.ts';

describe('scanMemoryContent — 正则模式', () => {
  it('OpenAI key', () => {
    const r = scanMemoryContent('token=sk-abcdefghijklmnopqrstuvwxyz1234567890');
    expect(r.hasSecret).toBe(true);
    expect(r.kinds).toContain('openai');
  });

  it('GitHub PAT (ghp_/gho_/ghs_/github_pat_)', () => {
    for (const prefix of ['ghp_', 'gho_', 'ghs_', 'github_pat_']) {
      const r = scanMemoryContent(`my token is ${prefix}ABCDEFGHIJKLMNOPQRSTUVWXYZabc123`);
      expect(r.kinds).toContain('github');
    }
  });

  it('Slack token (xoxb/xoxp/...)', () => {
    // 字面量拆分拼接：运行时仍是合法假 token（供本扫描器识别），
    // 但源码中不出现连续字面量，避免 GitHub push protection 误报拦截开源推送
    const r = scanMemoryContent('slack: ' + ['xox', 'b-', '1234567890-abcdefghijklmn'].join(''));
    expect(r.kinds).toContain('slack');
  });

  it('AWS access key (AKIA prefix)', () => {
    const r = scanMemoryContent('aws_access_key_id=AKIAIOSFODNN7EXAMPLE');
    expect(r.kinds).toContain('aws');
  });

  it('JWT (header.payload.sig)', () => {
    const r = scanMemoryContent(
      'token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart12345',
    );
    expect(r.kinds).toContain('jwt');
  });

  it('Private key block', () => {
    const r = scanMemoryContent(
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...lots...\n-----END RSA PRIVATE KEY-----',
    );
    expect(r.kinds).toContain('private_key');
  });

  it('generic KV: api_key/secret/token/password =', () => {
    for (const key of ['api_key', 'secret', 'token', 'password']) {
      const r = scanMemoryContent(`${key}=abcd1234efgh5678`);
      expect(r.kinds).toContain('generic_kv');
    }
  });

  it('普通中文文本 → 无命中', () => {
    const r = scanMemoryContent('用户偏好用 pnpm 管理依赖，禁止提交 npm install');
    expect(r.hasSecret).toBe(false);
  });

  it('英文偏好文本 → 无命中', () => {
    const r = scanMemoryContent('use pnpm instead of npm; never commit yarn.lock');
    expect(r.hasSecret).toBe(false);
  });
});

describe('scanMemoryContent — 高熵检测', () => {
  it('长 base64 串（高熵） → 命中', () => {
    const b64 = `aGVsbG90aGVyZWlzYWxvbmdzdHJpbmc=${'x'.repeat(40)}`;
    const r = scanMemoryContent(`here is a key: ${b64}`);
    expect(r.kinds).toContain('high_entropy');
  });

  it('长 hex 串（高熵） → 命中', () => {
    const hex = `d41d8cd98f00b204e9800998ecf8427e${'f'.repeat(40)}`;
    const r = scanMemoryContent(`sha256=${hex}`);
    expect(r.kinds).toContain('high_entropy');
  });

  it('短熵串（< 40 chars） → 不命中', () => {
    const r = scanMemoryContent('abcdef1234567890');
    expect(r.kinds).not.toContain('high_entropy');
  });

  it('长但低熵串（自然语言）→ 不命中', () => {
    const text = 'the quick brown fox jumps over the lazy dog every single day';
    const r = scanMemoryContent(text);
    expect(r.kinds).not.toContain('high_entropy');
  });

  it('长中文自然语言（无空格、熵 > 4.5）→ 不命中', () => {
    const text =
      '用户在 2026-05-14 自我介绍为「一名开发者」。后续技术交流默认按开发者语境处理：可直接使用技术术语、关注实现细节、无需基础概念解释。';
    const r = scanMemoryContent(text);
    expect(r.kinds).not.toContain('high_entropy');
    expect(r.hasSecret).toBe(false);
  });

  it('长中文 detail → guardMemoryWrite 不误拒', () => {
    const r = guardMemoryWrite({
      layer: 'longterm',
      kind: 'user_preference',
      content: '用户有两个孩子',
      detail:
        '2025-10-20 用户主动提到自己有两个孩子。可在合适的闲聊话题中自然地问起孩子年龄和近况，不要追问太密。',
      scope: {},
      source: { type: 'user_explicit', messageId: 'msg_test' as MessageId },
    });
    expect(r.ok).toBe(true);
  });

  it('disableHighEntropy: 关掉熵检测', () => {
    const b64 = 'a'.repeat(60);
    const r = scanMemoryContent(b64, { enableHighEntropy: false });
    expect(r.kinds).not.toContain('high_entropy');
  });

  it('custom entropy threshold', () => {
    const moderate = 'abcdefghijklmnopqrstuvwxyz0123456789abcdefghij'; // 46 chars
    const r = scanMemoryContent(moderate, { entropyThreshold: 5.0 });
    expect(r.kinds).not.toContain('high_entropy');
  });
});

describe('guardMemoryWrite', () => {
  const baseInput = {
    layer: 'longterm' as MemoryLayer,
    kind: 'user_preference' as MemoryKind,
    scope: {},
    source: { type: 'user_explicit' as const, messageId: 'msg_test' as MessageId },
  };

  it('无 secret → ok', () => {
    const r = guardMemoryWrite({ ...baseInput, content: 'use pnpm' });
    expect(r.ok).toBe(true);
  });

  it('content 含 OpenAI key → 拒收', () => {
    const r = guardMemoryWrite({
      ...baseInput,
      content: 'token=sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('openai');
  });

  it('detail 含 private key → 拒收', () => {
    const r = guardMemoryWrite({
      ...baseInput,
      content: 'safe content',
      detail: '-----BEGIN RSA PRIVATE KEY-----\nstuff\n-----END RSA PRIVATE KEY-----',
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('private_key');
  });

  it('detail 与 content 合并扫描（任一命中即拒）', () => {
    const r = guardMemoryWrite({
      ...baseInput,
      content: 'safe',
      detail: 'aws=AKIAIOSFODNN7EXAMPLE',
    });
    expect(r.ok).toBe(false);
  });
});

describe('redactMemoryContent', () => {
  it('replaces matches with placeholders', () => {
    const text = 'api_key=abcdef1234567890 secret=zzzz';
    const out = redactMemoryContent(text);
    expect(out).not.toContain('abcdef1234567890');
    expect(out).not.toContain('zzzz');
    expect(out).toContain('<REDACTED');
  });

  it('preserves non-secret text', () => {
    const text = 'use pnpm; no comments';
    expect(redactMemoryContent(text)).toBe(text);
  });

  it('multiple matches all replaced', () => {
    const text = 'a AKIAIOSFODNN7EXAMPLE and sk-abcdefghijklmnopqrstuvwxyz1234567890 b';
    const out = redactMemoryContent(text);
    expect(out).not.toContain('AKIA');
    expect(out).not.toContain('sk-abc');
  });
});

describe('createMemorySecretScanner', () => {
  it('returns a function with same behavior', () => {
    const scanner = createMemorySecretScanner();
    const a = scanner('api_key=zzzzzzzzzzzzzzzzzzzzz');
    const b = scanMemoryContent('api_key=zzzzzzzzzzzzzzzzzzzzz');
    expect(a.kinds).toEqual(b.kinds);
  });

  it('factory options propagate', () => {
    const scanner = createMemorySecretScanner({ disableGenericKv: true });
    const r = scanner('api_key=zzzzzzzzzzzzzzzzzzzzz');
    expect(r.kinds).not.toContain('generic_kv');
  });
});
